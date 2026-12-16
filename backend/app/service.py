from dataclasses import dataclass, field
from time import perf_counter

from app.contacts import calculate_contacts, find_water_bridges
from app.contact_classification import summarize_interactions, summarize_ligand_interactions
from app.comparison import compare_analyses
from app.confidence import analyze_plddt_confidence
from app.interfaces import analyze_interfaces
from app.integrations.alphafold import AlphaFoldStructure, fetch_alphafold_structure
from app.integrations.rcsb import fetch_rcsb_structure
from app.integrations.rcsb import RcsbStructure
from app.integrations.uniprot import fetch_uniprot_annotations
from app.models import AlphaFoldAnalysisResponse, AnalysisResponse, ContactRecord, GlobalModelScores, PaeSummary, RcsbAnalysisResponse, ResidueConfidence, StructureComparisonResponse, StructureMetadata
from app.trust_score import assign_trust_label
from app.parser import detect_model_source_from_cif, detect_structure_format_from_filename, parse_pdb_content


@dataclass(frozen=True)
class AnalysisTiming:
    parse_ms: float
    contacts_ms: float
    response_ms: float
    # Per-step breakdown (ms), e.g. {"bsa": 95.1, "ligand_validity": 310.4}. Steps run
    # inside the phases above, except "clashes", which runs between contacts and response.
    steps: dict[str, float] = field(default_factory=dict)

    @property
    def total_ms(self) -> float:
        return self.parse_ms + self.contacts_ms + self.steps.get("clashes", 0.0) + self.response_ms

    def as_header_value(self, read_ms: float | None = None) -> str:
        parts = []
        if read_ms is not None:
            parts.append(f"read_ms={read_ms:.2f}")
        parts.extend(
            [
                f"parse_ms={self.parse_ms:.2f}",
                f"contacts_ms={self.contacts_ms:.2f}",
                f"response_ms={self.response_ms:.2f}",
                f"analysis_ms={self.total_ms:.2f}",
            ]
        )
        parts.extend(f"{name}_ms={ms:.2f}" for name, ms in self.steps.items())
        return ", ".join(parts)


@dataclass(frozen=True)
class TimedAnalysis:
    response: AnalysisResponse
    timing: AnalysisTiming


@dataclass(frozen=True)
class TimedRcsbAnalysis:
    response: RcsbAnalysisResponse
    timing: AnalysisTiming


@dataclass(frozen=True)
class TimedAlphaFoldAnalysis:
    response: AlphaFoldAnalysisResponse
    timing: AnalysisTiming


def build_confidence_lookup(
    residue_confidences: list[ResidueConfidence],
) -> dict[tuple[str, str], ResidueConfidence]:
    """Map (chain_id, residue_number) → ResidueConfidence for O(1) lookups."""
    return {(rc.chain_id, rc.residue_number): rc for rc in residue_confidences}


def annotate_contacts_with_confidence(
    contacts: list[ContactRecord],
    confidence_lookup: dict[tuple[str, str], ResidueConfidence],
) -> list[ContactRecord]:
    """Return a new list of ContactRecords with pLDDT confidence fields filled in."""
    LOW_CATEGORIES = {"low", "very_low"}
    annotated = []
    for contact in contacts:
        src = confidence_lookup.get((contact.chain_a, contact.residue_a))
        tgt = confidence_lookup.get((contact.chain_b, contact.residue_b))
        warning = bool(
            (src is not None and src.category in LOW_CATEGORIES) or
            (tgt is not None and tgt.category in LOW_CATEGORIES)
        )
        annotated_contact = contact.model_copy(update={
            "source_residue_confidence": src,
            "target_residue_confidence": tgt,
            "confidence_warning": warning,
        })
        annotated.append(annotated_contact.model_copy(update={"trust_label": assign_trust_label(annotated_contact)}))
    return annotated


def analyze_pdb_content(
    content: bytes,
    filename: str | None = None,
    cutoff_angstrom: float = 4.0,
    pae: PaeSummary | None = None,
    pae_warnings: list[str] | None = None,
    global_scores: GlobalModelScores | None = None,
) -> AnalysisResponse:
    """Run the MVP analysis pipeline for uploaded structure content."""
    return analyze_pdb_content_with_timing(
        content,
        filename=filename,
        cutoff_angstrom=cutoff_angstrom,
        pae=pae,
        pae_warnings=pae_warnings,
        global_scores=global_scores,
    ).response


def compare_pdb_contents(
    content_a: bytes,
    content_b: bytes,
    filename_a: str | None = None,
    filename_b: str | None = None,
    cutoff_angstrom: float = 4.0,
) -> StructureComparisonResponse:
    import logging
    from app.dockq import DockQError, compute_dockq
    from app.integrations.tmalign import TmAlignError, run_tmalign
    from app.lddt import LddtError, compute_lddt, compute_lddt_pli
    from app.models import DockqResult, LddtPliResult, LddtResult, TmAlignResult

    log = logging.getLogger(__name__)
    analysis_a = analyze_pdb_content(content_a, filename=filename_a, cutoff_angstrom=cutoff_angstrom)
    analysis_b = analyze_pdb_content(content_b, filename=filename_b, cutoff_angstrom=cutoff_angstrom)
    result = compare_analyses(analysis_a, analysis_b)

    try:
        tm = run_tmalign(content_a, content_b, filename_a, filename_b)
        result.tm_align = TmAlignResult(**tm)
    except TmAlignError as exc:
        log.warning("TM-align skipped: %s", exc)

    # lDDT of A (model) vs B (reference); fails soft when residues don't match.
    try:
        result.lddt = LddtResult(**compute_lddt(content_a, content_b, filename_a, filename_b))
    except LddtError as exc:
        log.info("lDDT skipped: %s", exc)

    # lDDT-PLI (protein–ligand interface); only when both structures share a ligand.
    try:
        result.lddt_pli = LddtPliResult(**compute_lddt_pli(content_a, content_b, filename_a, filename_b))
    except LddtError as exc:
        log.info("lDDT-PLI skipped: %s", exc)

    # DockQ (complex quality); only for multi-chain structures with a shared interface.
    try:
        result.dockq = DockqResult(**compute_dockq(content_a, content_b, filename_a, filename_b))
    except DockQError as exc:
        log.info("DockQ skipped: %s", exc)

    return result


PREDICTED_SOURCES = {"alphafold", "boltz", "chai"}


def _compute_secondary_structure(atoms):
    """Geometric (P-SEA) secondary-structure estimate; fail-soft to None."""
    import logging

    from app.models import ChainSecondaryStructure, ResidueSecondaryStructure, SecondaryStructure, SecondaryStructureSummary
    from app.secondary_structure import compute_secondary_structure

    try:
        raw = compute_secondary_structure(atoms)
        if raw["summary"]["residue_count"] == 0:
            return None
        return SecondaryStructure(
            summary=SecondaryStructureSummary(**raw["summary"]),
            chains=[
                ChainSecondaryStructure(
                    chain_id=c["chain_id"],
                    residues=[ResidueSecondaryStructure(**r) for r in c["residues"]],
                )
                for c in raw["chains"]
            ],
        )
    except Exception as exc:  # pragma: no cover - defensive
        logging.getLogger(__name__).info("Secondary structure skipped: %s", exc)
        return None


def _compute_pockets(atoms) -> list:
    """Geometric binding-pocket estimate; fail-soft to an empty list."""
    import logging

    from app.models import Pocket, PocketResidue
    from app.pockets import PocketError, detect_pockets

    try:
        return [
            Pocket(
                rank=p["rank"],
                volume_angstrom3=p["volume_angstrom3"],
                druggability=p["druggability"],
                mean_enclosure=p["mean_enclosure"],
                center=p["center"],
                lining_residues=[PocketResidue(**r) for r in p["lining_residues"]],
            )
            for p in detect_pockets(atoms)
        ]
    except (PocketError, Exception) as exc:  # pragma: no cover - defensive
        logging.getLogger(__name__).info("Pocket detection skipped: %s", exc)
        return []


def _compute_clashes(structure):
    """Proper VDW steric clashes; fail-soft to an empty list."""
    import logging

    from app.clashes import detect_clashes

    try:
        return detect_clashes(structure)
    except Exception as exc:  # pragma: no cover - defensive
        logging.getLogger(__name__).info("Clash detection skipped: %s", exc)
        return []


def _mark_clash_contacts(contacts, clashes):
    from app.clashes import mark_clash_contacts

    try:
        return mark_clash_contacts(contacts, clashes)
    except Exception:  # pragma: no cover - defensive
        return contacts


_WATER_NAMES = {"HOH", "WAT", "DOD", "H2O", "TIP", "SOL"}


def _paratope_map(contacts, antibody_chain_ids: set[str], polymer_chain_ids: set[str]) -> dict:
    """For each antibody chain, which of its residues contact an antigen (a non-antibody
    polymer chain), and which antigen chains. Waters/ligands are excluded so 'paratope'
    means genuine antibody–antigen protein contacts."""
    out: dict[str, dict] = {}

    def _record(ab_chain: str, ab_res: str, ag_chain: str, ag_name: str):
        if ag_chain in antibody_chain_ids or ag_chain not in polymer_chain_ids:
            return
        if ag_name.upper() in _WATER_NAMES:
            return
        entry = out.setdefault(ab_chain, {"residues": set(), "antigen_chains": set()})
        entry["residues"].add(ab_res)
        entry["antigen_chains"].add(ag_chain)

    for c in contacts:
        a_ab, b_ab = c.chain_a in antibody_chain_ids, c.chain_b in antibody_chain_ids
        if a_ab and not b_ab:
            _record(c.chain_a, c.residue_a, c.chain_b, c.residue_name_b)
        elif b_ab and not a_ab:
            _record(c.chain_b, c.residue_b, c.chain_a, c.residue_name_a)
    return out


def _compute_antibody(atoms, residue_confidences, contacts, polymer_chain_ids):
    """Antibody Fv/CDR annotation; fail-soft to None. Adds per-CDR mean pLDDT, CDR
    boundaries under each numbering scheme, and paratope residues (CDR residues that
    contact an antigen chain)."""
    import logging

    from app.antibody import annotate_antibody
    from app.models import AntibodyAnalysis, AntibodyCdr, AntibodyChain

    try:
        raw = annotate_antibody(atoms)
        if not raw:
            return None
        plddt = {(c.chain_id, c.residue_number): c.plddt for c in residue_confidences}
        antibody_chain_ids = {ch["chain_id"] for ch in raw}
        paratope = _paratope_map(contacts, antibody_chain_ids, set(polymer_chain_ids))

        def _cdr(chain_id: str, cdr: dict, para_residues: set) -> AntibodyCdr:
            vals = [plddt[(chain_id, rn)] for rn in cdr["residue_numbers"] if (chain_id, rn) in plddt]
            mean = round(sum(vals) / len(vals), 1) if vals else None
            para = [rn for rn in cdr["residue_numbers"] if rn in para_residues]
            return AntibodyCdr(**cdr, mean_plddt=mean, paratope_residues=para)

        schemes_seen: set[str] = set()
        chains = []
        for ch in raw:
            cid = ch["chain_id"]
            para_residues = paratope.get(cid, {}).get("residues", set())
            cdrs = [_cdr(cid, cdr, para_residues) for cdr in ch["cdrs"]]
            cdr_schemes = None
            if ch.get("cdr_schemes"):
                cdr_schemes = {}
                for scheme, scheme_cdrs in ch["cdr_schemes"].items():
                    cdr_schemes[scheme] = [_cdr(cid, cdr, para_residues) for cdr in scheme_cdrs]
                    schemes_seen.add(scheme)
            antigen_chains = sorted(paratope.get(cid, {}).get("antigen_chains", set()))
            chains.append(AntibodyChain(
                chain_id=cid, domain_type=ch["domain_type"], identity=ch["identity"],
                cdrs=cdrs, cdr_schemes=cdr_schemes, antigen_chains=antigen_chains,
            ))
        schemes = [s for s in ("imgt", "kabat", "martin", "aho") if s in schemes_seen] or ["imgt"]
        return AntibodyAnalysis(chains=chains, schemes=schemes)
    except Exception as exc:  # pragma: no cover - defensive
        logging.getLogger(__name__).info("Antibody annotation skipped: %s", exc)
        return None


def _add_interface_bsa(interface_analysis, content: bytes):
    """Attach buried surface area (dSASA) to each chain pair; fail soft."""
    import logging

    from app.sasa import SasaError, compute_interface_bsa

    try:
        pairs = [(cp.chain_a, cp.chain_b) for cp in interface_analysis.chain_pairs]
        bsa = compute_interface_bsa(content, pairs)
    except (SasaError, Exception) as exc:  # pragma: no cover - defensive
        logging.getLogger(__name__).info("Interface BSA skipped: %s", exc)
        return interface_analysis

    new_pairs = [
        cp.model_copy(update={"interface_bsa": bsa.get((cp.chain_a, cp.chain_b))})
        for cp in interface_analysis.chain_pairs
    ]
    return interface_analysis.model_copy(update={"chain_pairs": new_pairs})


def compute_ligand_validity(content: bytes, filename: str | None) -> list:
    """Run the RDKit + PoseBusters validity pass; fail soft to an empty list."""
    import logging

    from app.integrations.chemistry import ChemistryError, analyze_ligand_validity
    from app.models import LigandValidity

    try:
        raw = analyze_ligand_validity(content, filename)
        return [LigandValidity(**item) for item in raw]
    except ChemistryError as exc:
        logging.getLogger(__name__).warning("Ligand validity skipped: %s", exc)
        return []
    except Exception as exc:  # pragma: no cover - defensive
        logging.getLogger(__name__).warning("Ligand validity failed: %s", exc)
        return []


def _timed(steps: dict[str, float], name: str, fn, *args, **kwargs):
    started = perf_counter()
    try:
        return fn(*args, **kwargs)
    finally:
        steps[name] = steps.get(name, 0.0) + elapsed_ms(started)


def analyze_pdb_content_with_timing(
    content: bytes,
    filename: str | None = None,
    cutoff_angstrom: float = 4.0,
    metadata: StructureMetadata | None = None,
    pae: PaeSummary | None = None,
    pae_warnings: list[str] | None = None,
    global_scores: GlobalModelScores | None = None,
    include_validity: bool = False,
) -> TimedAnalysis:
    """Run analysis and return coarse timings for development diagnostics.

    ``include_validity`` runs the RDKit + PoseBusters physical-validity pass on bound
    ligands. It is opt-in because it is heavier than the core pipeline (kept off for
    batch requests). Fails soft: validity errors are logged and skipped.
    """
    structure_id = structure_id_from_filename(filename)
    steps: dict[str, float] = {}

    parse_started = perf_counter()
    structure = parse_pdb_content(
        content,
        structure_id=structure_id,
        file_format=detect_structure_format_from_filename(filename),
    )
    parse_ms = elapsed_ms(parse_started)

    # Auto-detect Boltz/Chai/AlphaFold from CIF header when not already known
    if metadata is None:
        try:
            text = content.decode("utf-8", errors="replace")
            detected = detect_model_source_from_cif(text)
            if detected in PREDICTED_SOURCES:
                metadata = StructureMetadata(source=detected)  # type: ignore[arg-type]
        except Exception:
            pass

    contacts_started = perf_counter()
    contacts, contact_warnings = calculate_contacts(structure, cutoff_angstrom=cutoff_angstrom)
    water_bridges = find_water_bridges(structure)
    contacts_ms = elapsed_ms(contacts_started)

    # Proper steric clashes (VDW overlap between non-bonded atoms). Tag the matching
    # contact rows *before* trust labels so the "possible-clash" label reflects real clashes.
    clashes = _timed(steps, "clashes", _compute_clashes, structure)
    contacts = _mark_clash_contacts(contacts, clashes)

    response_started = perf_counter()
    is_predicted = metadata is not None and metadata.source in PREDICTED_SOURCES
    confidence, residue_confidences, confidence_warnings = _timed(
        steps, "confidence", analyze_plddt_confidence, structure, force_predicted=is_predicted
    )
    confidence_lookup = build_confidence_lookup(residue_confidences)
    contacts = annotate_contacts_with_confidence(contacts, confidence_lookup)
    summary = structure.summary.model_copy(update={"contact_count": len(contacts)})
    interface_analysis = _timed(steps, "interfaces", analyze_interfaces, contacts, residue_confidences)

    pae_matrix = None
    if pae is not None and pae.matrix:
        from app.interface_confidence import enrich_interface_confidence
        interface_analysis, pae_matrix = enrich_interface_confidence(interface_analysis, pae, structure)

    # Interface buried surface area (dSASA) — heavy, so only on the interactive path.
    if include_validity and interface_analysis and interface_analysis.chain_pairs:
        interface_analysis = _timed(steps, "bsa", _add_interface_bsa, interface_analysis, content)

    ligand_validity: list = []
    if include_validity and structure.ligands:
        ligand_validity = _timed(steps, "ligand_validity", compute_ligand_validity, content, filename)

    secondary_structure = _timed(steps, "secondary_structure", _compute_secondary_structure, structure.atoms)
    pockets = _timed(steps, "pockets", _compute_pockets, structure.atoms) if include_validity else []
    antibody = (
        _timed(
            steps, "antibody", _compute_antibody,
            structure.atoms, residue_confidences, contacts, {c.id for c in structure.chains},
        )
        if include_validity
        else None
    )

    # Authoritative clash count/list come from the atom-level VDW detector, not the
    # residue-level contact table.
    interaction_summary = summarize_interactions(contacts).model_copy(
        update={"possible_clash_count": len(clashes), "possible_clashes": clashes}
    )

    model_started = perf_counter()
    ligand_interactions = summarize_ligand_interactions(contacts, water_bridges=water_bridges, ligands=structure.ligands)
    response = AnalysisResponse(
        summary=summary,
        metadata=metadata,
        global_scores=global_scores,
        confidence=confidence,
        residue_confidences=residue_confidences,
        pae=pae,
        pae_matrix=pae_matrix,
        interaction_summary=interaction_summary,
        ligand_interactions=ligand_interactions,
        ligand_validity=ligand_validity,
        secondary_structure=secondary_structure,
        pockets=pockets,
        antibody=antibody,
        water_bridges=water_bridges,
        chains=structure.chains,
        ligands=structure.ligands,
        contacts=contacts,
        interface_analysis=interface_analysis,
        warnings=[*structure.warnings, *contact_warnings, *confidence_warnings, *(pae_warnings or [])],
    )
    steps["build_response"] = elapsed_ms(model_started)
    response_ms = elapsed_ms(response_started)

    return TimedAnalysis(
        response=response,
        timing=AnalysisTiming(
            parse_ms=parse_ms,
            contacts_ms=contacts_ms,
            response_ms=response_ms,
            steps=steps,
        ),
    )


def analyze_rcsb_id_with_timing(
    pdb_id: str,
    cutoff_angstrom: float = 4.0,
) -> TimedRcsbAnalysis:
    rcsb_structure = fetch_rcsb_structure(pdb_id)
    analysis = analyze_pdb_content_with_timing(
        rcsb_structure.content,
        filename=rcsb_structure.filename,
        cutoff_angstrom=cutoff_angstrom,
        metadata=rcsb_structure.metadata,
        include_validity=True,
    )
    return TimedRcsbAnalysis(
        response=rcsb_response_from_structure(rcsb_structure, analysis.response),
        timing=analysis.timing,
    )


def analyze_alphafold_id_with_timing(
    uniprot_id: str,
    cutoff_angstrom: float = 4.0,
) -> TimedAlphaFoldAnalysis:
    alphafold_structure = fetch_alphafold_structure(uniprot_id)
    analysis = analyze_pdb_content_with_timing(
        alphafold_structure.content,
        filename=alphafold_structure.filename,
        cutoff_angstrom=cutoff_angstrom,
        metadata=alphafold_structure.metadata,
        include_validity=True,
    )
    uniprot_annotations = fetch_uniprot_annotations(uniprot_id)
    enriched = analysis.response.model_copy(update={"uniprot_annotations": uniprot_annotations})
    return TimedAlphaFoldAnalysis(
        response=alphafold_response_from_structure(alphafold_structure, enriched),
        timing=analysis.timing,
    )


def rcsb_response_from_structure(
    rcsb_structure: RcsbStructure,
    analysis: AnalysisResponse,
) -> RcsbAnalysisResponse:
    return RcsbAnalysisResponse(
        filename=rcsb_structure.filename,
        structure_text=rcsb_structure.content.decode("utf-8"),
        analysis=analysis,
    )


def alphafold_response_from_structure(
    alphafold_structure: AlphaFoldStructure,
    analysis: AnalysisResponse,
) -> AlphaFoldAnalysisResponse:
    return AlphaFoldAnalysisResponse(
        filename=alphafold_structure.filename,
        structure_text=alphafold_structure.content.decode("utf-8"),
        analysis=analysis,
    )


def structure_id_from_filename(filename: str | None) -> str:
    if not filename:
        return "uploaded"
    return filename.rsplit("/", maxsplit=1)[-1].rsplit(".", maxsplit=1)[0] or "uploaded"


def elapsed_ms(started_at: float) -> float:
    return (perf_counter() - started_at) * 1000
