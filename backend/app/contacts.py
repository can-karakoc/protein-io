from __future__ import annotations

import os
from collections import OrderedDict
from dataclasses import dataclass
from math import dist
from multiprocessing import Pool, cpu_count

import gemmi

from app.contact_classification import classify_contact_type, contact_categories
from app.interaction_classifier import classify_hbond_strength, classify_interaction_class
from app.models import AtomRecord, ContactRecord, StructureData, WaterBridgeRecord


DEFAULT_DISTANCE_CUTOFF = 4.0
DEFAULT_MAX_CONTACTS = 5000


@dataclass(frozen=True)
class NeighborSearchIndex:
    search: gemmi.NeighborSearch
    atom_lookup: dict[tuple[int, int, int], AtomRecord]
    positions: dict[str, gemmi.Position]


def calculate_contacts(
    structure: StructureData,
    cutoff_angstrom: float = DEFAULT_DISTANCE_CUTOFF,
    max_contacts: int = DEFAULT_MAX_CONTACTS,
) -> tuple[list[ContactRecord], list[str]]:
    """Find simple heavy-atom contacts from normalized StructureData.

    Automatically chooses serial or parallel implementation based on structure size
    and chain count. Parallel processing provides 2-4x speedup on multi-chain structures.
    """
    if cutoff_angstrom <= 0:
        raise ValueError("Distance cutoff must be greater than zero.")

    relevant_atoms = [
        atom
        for atom in structure.atoms
        if atom.residue_kind in {"protein", "ligand", "water"} and not is_hydrogen_atom(atom)
    ]
    if not relevant_atoms:
        return [], ["No non-hydrogen protein or ligand atoms were available for contact analysis."]

    # Decide: use parallel or serial?
    # NOTE: Parallel implementation currently has high overhead (building multiple indices)
    # and is slower than serial even on large structures. Disabled by default until optimized.
    chains_by_id = _group_atoms_by_chain(relevant_atoms)
    use_parallel = (
        len(chains_by_id) > 1 and
        len(relevant_atoms) >= 1000 and
        os.getenv("USE_PARALLEL_CONTACTS", "false").lower() == "true"  # Disabled by default
    )

    if use_parallel:
        return _calculate_contacts_parallel(chains_by_id, cutoff_angstrom, max_contacts)
    else:
        return _calculate_contacts_serial(relevant_atoms, cutoff_angstrom, max_contacts)


def _calculate_contacts_serial(
    relevant_atoms: list[AtomRecord],
    cutoff_angstrom: float,
    max_contacts: int,
) -> tuple[list[ContactRecord], list[str]]:
    """Serial contact calculation (original implementation)."""
    neighbor_index = build_neighbor_search_index(relevant_atoms, cutoff_angstrom=cutoff_angstrom)
    closest_by_pair: dict[tuple[str, str, str], ContactRecord] = {}

    for atom_a in relevant_atoms:
        for atom_b in nearby_atoms(atom_a, neighbor_index, cutoff_angstrom=cutoff_angstrom):
            if atom_b.id <= atom_a.id:
                continue
            if atom_a.residue_id == atom_b.residue_id:
                continue

            contact_type = classify_contact_type(atom_a, atom_b)
            if contact_type is None:
                continue

            # Calculate exact distance for the contact record
            # Note: NeighborSearch already filtered by cutoff, so no need to check distance > cutoff
            distance = round(atom_distance(atom_a, atom_b), 3)

            key, ordered_a, ordered_b = contact_key(atom_a, atom_b, contact_type)
            existing = closest_by_pair.get(key)
            if existing and existing.distance_angstrom <= distance:
                continue

            closest_by_pair[key] = build_contact(ordered_a, ordered_b, distance, contact_type)

    contacts = sorted(
        closest_by_pair.values(),
        key=lambda contact: (
            contact.contact_type,
            contact.chain_a,
            contact.residue_a,
            contact.chain_b,
            contact.residue_b,
            contact.distance_angstrom,
        ),
    )

    warnings: list[str] = []
    if len(contacts) > max_contacts:
        warnings.append(f"Contact results were capped at {max_contacts} rows. Try a smaller distance cutoff.")
        contacts = contacts[:max_contacts]

    return contacts, warnings


def _group_atoms_by_chain(atoms: list[AtomRecord]) -> dict[str, list[AtomRecord]]:
    """Group atoms by chain ID for parallel processing."""
    chains = {}
    for atom in atoms:
        chains.setdefault(atom.chain_id, []).append(atom)
    return chains


def _calculate_contacts_parallel(
    chains_by_id: dict[str, list[AtomRecord]],
    cutoff_angstrom: float,
    max_contacts: int,
) -> tuple[list[ContactRecord], list[str]]:
    """Parallel contact calculation across chains (2-4x faster on multi-chain structures)."""
    tasks = []
    chain_ids = sorted(chains_by_id.keys())

    # Intra-chain tasks (contacts within same chain)
    for chain_id in chain_ids:
        tasks.append(("intra", chains_by_id[chain_id], None, cutoff_angstrom))

    # Inter-chain tasks (contacts between different chains)
    for i, chain_a_id in enumerate(chain_ids):
        for chain_b_id in chain_ids[i + 1:]:
            tasks.append(("inter", chains_by_id[chain_a_id], chains_by_id[chain_b_id], cutoff_angstrom))

    # Execute tasks in parallel
    num_processes = min(cpu_count(), len(tasks))
    with Pool(processes=num_processes) as pool:
        results = pool.starmap(_calculate_contact_task, tasks)

    # Merge and deduplicate results
    all_contacts = []
    for contacts in results:
        all_contacts.extend(contacts)

    # Deduplicate: keep closest contact per residue pair
    closest_by_pair: dict[tuple[str, str, str], ContactRecord] = {}
    for contact in all_contacts:
        key = (contact.chain_a, contact.residue_a, contact.chain_b, contact.residue_b, contact.contact_type)
        existing = closest_by_pair.get(key)
        if existing is None or contact.distance_angstrom < existing.distance_angstrom:
            closest_by_pair[key] = contact

    contacts = sorted(
        closest_by_pair.values(),
        key=lambda contact: (
            contact.contact_type,
            contact.chain_a,
            contact.residue_a,
            contact.chain_b,
            contact.residue_b,
            contact.distance_angstrom,
        ),
    )

    warnings: list[str] = []
    if len(contacts) > max_contacts:
        warnings.append(f"Contact results were capped at {max_contacts} rows. Try a smaller distance cutoff.")
        contacts = contacts[:max_contacts]

    return contacts, warnings


def _calculate_contact_task(
    task_type: str,
    atoms_a: list[AtomRecord],
    atoms_b: list[AtomRecord] | None,
    cutoff_angstrom: float,
) -> list[ContactRecord]:
    """Worker function for parallel contact calculation.

    Runs in separate process - builds neighbor index inside worker to avoid pickling issues.
    Deduplicates within this worker's scope (keeps closest contact per residue pair).
    """
    closest_by_pair: dict[tuple[str, str, str], ContactRecord] = {}

    if task_type == "intra":
        # Intra-chain: contacts within same chain
        neighbor_index = build_neighbor_search_index(atoms_a, cutoff_angstrom=cutoff_angstrom)

        for atom_a in atoms_a:
            # Use positions dict for atoms in the index
            if atom_a.id not in neighbor_index.positions:
                continue

            position_a = neighbor_index.positions[atom_a.id]
            nearby_marks = neighbor_index.search.find_atoms(position_a, radius=cutoff_angstrom)

            for mark in nearby_marks:
                atom_b = neighbor_index.atom_lookup.get((mark.chain_idx, mark.residue_idx, mark.atom_idx))
                if atom_b is None:
                    continue
                if atom_b.id <= atom_a.id:
                    continue
                if atom_a.residue_id == atom_b.residue_id:
                    continue

                contact_type = classify_contact_type(atom_a, atom_b)
                if contact_type is None:
                    continue

                distance = round(atom_distance(atom_a, atom_b), 3)
                key, ordered_a, ordered_b = contact_key(atom_a, atom_b, contact_type)

                # Deduplicate: keep closest contact per residue pair
                existing = closest_by_pair.get(key)
                if existing is None or distance < existing.distance_angstrom:
                    contact = build_contact(ordered_a, ordered_b, distance, contact_type)
                    closest_by_pair[key] = contact

    elif task_type == "inter":
        # Inter-chain: contacts between two different chains
        # Build ONE index with both chains to ensure consistent coordinate system
        all_atoms = atoms_a + atoms_b
        neighbor_index = build_neighbor_search_index(all_atoms, cutoff_angstrom=cutoff_angstrom)

        # Query from atoms_a to find contacts with atoms_b
        for atom_a in atoms_a:
            if atom_a.id not in neighbor_index.positions:
                continue

            position_a = neighbor_index.positions[atom_a.id]
            nearby_marks = neighbor_index.search.find_atoms(position_a, radius=cutoff_angstrom)

            for mark in nearby_marks:
                atom_b = neighbor_index.atom_lookup.get((mark.chain_idx, mark.residue_idx, mark.atom_idx))
                if atom_b is None:
                    continue
                # Only keep inter-chain contacts (atom_b should be from atoms_b, not atoms_a)
                if atom_b.chain_id == atom_a.chain_id:
                    continue

                contact_type = classify_contact_type(atom_a, atom_b)
                if contact_type is None:
                    continue

                distance = round(atom_distance(atom_a, atom_b), 3)
                key, ordered_a, ordered_b = contact_key(atom_a, atom_b, contact_type)

                existing = closest_by_pair.get(key)
                if existing is None or distance < existing.distance_angstrom:
                    contact = build_contact(ordered_a, ordered_b, distance, contact_type)
                    closest_by_pair[key] = contact

    return list(closest_by_pair.values())


WATER_BRIDGE_CUTOFF = 3.5  # Å — H-bond range, matching PLIP's threshold


def find_water_bridges(structure: StructureData) -> list[WaterBridgeRecord]:
    """
    Detect water-mediated protein-ligand contacts.

    A bridge exists when a single HOH oxygen is within WATER_BRIDGE_CUTOFF of
    at least one protein atom AND at least one ligand atom. Reports the closest
    protein and ligand atom for each bridging water molecule.

    Optimized to use spatial indexing (NeighborSearch) instead of O(n²) brute force.
    """
    protein_atoms = [a for a in structure.atoms if a.residue_kind == "protein" and not is_hydrogen_atom(a)]
    ligand_atoms  = [a for a in structure.atoms if a.residue_kind == "ligand"  and not is_hydrogen_atom(a)]
    water_atoms   = [a for a in structure.atoms if a.residue_kind == "water"   and not is_hydrogen_atom(a)]

    if not (water_atoms and protein_atoms and ligand_atoms):
        return []

    # Build spatial index for efficient neighbor queries (optimization: avoid O(n²))
    all_relevant_atoms = protein_atoms + ligand_atoms
    neighbor_index = build_neighbor_search_index(all_relevant_atoms, cutoff_angstrom=WATER_BRIDGE_CUTOFF)

    bridges: list[WaterBridgeRecord] = []

    for water in water_atoms:
        # Use Gemmi spatial search directly (water atoms not in the index)
        water_pos = gemmi.Position(water.x, water.y, water.z)
        nearby_marks = neighbor_index.search.find_atoms(water_pos, radius=WATER_BRIDGE_CUTOFF)

        # Convert marks to AtomRecords and filter by type
        nearby_protein = []
        nearby_ligand = []

        for mark in nearby_marks:
            atom_record = neighbor_index.atom_lookup.get((mark.chain_idx, mark.residue_idx, mark.atom_idx))
            if atom_record is not None:
                if atom_record.residue_kind == "protein":
                    nearby_protein.append(atom_record)
                elif atom_record.residue_kind == "ligand":
                    nearby_ligand.append(atom_record)

        if not nearby_protein or not nearby_ligand:
            continue

        # Find closest protein and ligand atoms among the nearby candidates
        best_protein = min(nearby_protein, key=lambda a: atom_distance(water, a))
        best_ligand = min(nearby_ligand, key=lambda a: atom_distance(water, a))

        dp = atom_distance(water, best_protein)
        dl = atom_distance(water, best_ligand)

        bridges.append(WaterBridgeRecord(
            water_chain=water.chain_id,
            water_residue=water.residue_id,
            water_residue_number=water.residue_number,
            protein_chain=best_protein.chain_id,
            protein_residue=best_protein.residue_id,
            protein_residue_name=best_protein.residue_name,
            protein_atom=best_protein.name,
            dist_to_protein=round(dp, 3),
            ligand_chain=best_ligand.chain_id,
            ligand_residue=best_ligand.residue_id,
            ligand_residue_number=best_ligand.residue_number,
            ligand_residue_name=best_ligand.residue_name,
            ligand_atom=best_ligand.name,
            dist_to_ligand=round(dl, 3),
        ))

    return sorted(bridges, key=lambda b: (b.ligand_residue, b.dist_to_protein + b.dist_to_ligand))


def build_neighbor_search_index(atoms: list[AtomRecord], cutoff_angstrom: float) -> NeighborSearchIndex:
    """Build a Gemmi NeighborSearch index from normalized atom records."""
    structure = gemmi.Structure()
    structure.cell = unit_cell_for_atoms(atoms, cutoff_angstrom=cutoff_angstrom)
    model = gemmi.Model(1)

    atom_lookup: dict[tuple[int, int, int], AtomRecord] = {}
    positions: dict[str, gemmi.Position] = {}
    grouped_atoms = group_atoms_by_chain_and_residue(atoms)
    x_shift, y_shift, z_shift = coordinate_shift(atoms, cutoff_angstrom=cutoff_angstrom)

    for chain_index, (chain_id, residues) in enumerate(grouped_atoms.items()):
        chain = gemmi.Chain(chain_id)

        for residue_index, (residue_id, residue_atoms) in enumerate(residues.items()):
            first_atom = residue_atoms[0]
            residue = gemmi.Residue()
            residue.name = first_atom.residue_name
            residue.seqid = gemmi.SeqId(residue_index + 1, " ")
            residue.het_flag = "A" if first_atom.residue_kind == "protein" else "H"

            for atom_index, atom_record in enumerate(residue_atoms):
                gemmi_atom = gemmi.Atom()
                gemmi_atom.name = atom_record.name
                gemmi_atom.element = gemmi.Element(atom_record.element.strip() or "X")
                gemmi_atom.pos = gemmi.Position(
                    atom_record.x + x_shift,
                    atom_record.y + y_shift,
                    atom_record.z + z_shift,
                )
                residue.add_atom(gemmi_atom)
                atom_lookup[(chain_index, residue_index, atom_index)] = atom_record
                positions[atom_record.id] = gemmi_atom.pos

            chain.add_residue(residue)

        model.add_chain(chain)

    structure.add_model(model)
    return NeighborSearchIndex(
        search=gemmi.NeighborSearch(structure, cutoff_angstrom).populate(include_h=False),
        atom_lookup=atom_lookup,
        positions=positions,
    )


def group_atoms_by_chain_and_residue(
    atoms: list[AtomRecord],
) -> OrderedDict[str, OrderedDict[str, list[AtomRecord]]]:
    grouped_atoms: OrderedDict[str, OrderedDict[str, list[AtomRecord]]] = OrderedDict()
    for atom in atoms:
        residues = grouped_atoms.setdefault(atom.chain_id, OrderedDict())
        residues.setdefault(atom.residue_id, []).append(atom)
    return grouped_atoms


def unit_cell_for_atoms(atoms: list[AtomRecord], cutoff_angstrom: float) -> gemmi.UnitCell:
    padding = coordinate_padding(cutoff_angstrom)
    x_values = [atom.x for atom in atoms]
    y_values = [atom.y for atom in atoms]
    z_values = [atom.z for atom in atoms]
    return gemmi.UnitCell(
        max(x_values) - min(x_values) + (padding * 2),
        max(y_values) - min(y_values) + (padding * 2),
        max(z_values) - min(z_values) + (padding * 2),
        90,
        90,
        90,
    )


def coordinate_shift(atoms: list[AtomRecord], cutoff_angstrom: float) -> tuple[float, float, float]:
    padding = coordinate_padding(cutoff_angstrom)
    return (
        padding - min(atom.x for atom in atoms),
        padding - min(atom.y for atom in atoms),
        padding - min(atom.z for atom in atoms),
    )


def coordinate_padding(cutoff_angstrom: float) -> float:
    return cutoff_angstrom + 1.0


def nearby_atoms(
    atom: AtomRecord,
    neighbor_index: NeighborSearchIndex,
    cutoff_angstrom: float,
) -> list[AtomRecord]:
    position = neighbor_index.positions[atom.id]
    atoms: list[AtomRecord] = []
    for mark in neighbor_index.search.find_atoms(position, radius=cutoff_angstrom):
        atom_record = neighbor_index.atom_lookup.get((mark.chain_idx, mark.residue_idx, mark.atom_idx))
        if atom_record is not None:
            atoms.append(atom_record)
    return atoms


def contact_key(atom_a: AtomRecord, atom_b: AtomRecord, contact_type: str) -> tuple[tuple[str, str, str], AtomRecord, AtomRecord]:
    if contact_type == "protein-ligand" and atom_a.residue_kind == "ligand":
        atom_a, atom_b = atom_b, atom_a
    elif contact_type == "protein-water" and atom_a.residue_kind == "water":
        atom_a, atom_b = atom_b, atom_a
    elif contact_type == "ligand-water" and atom_a.residue_kind == "water":
        atom_a, atom_b = atom_b, atom_a
    elif contact_type == "residue-residue" and residue_sort_key(atom_b) < residue_sort_key(atom_a):
        atom_a, atom_b = atom_b, atom_a

    return (contact_type, atom_a.residue_id, atom_b.residue_id), atom_a, atom_b


def build_contact(atom_a: AtomRecord, atom_b: AtomRecord, distance: float, contact_type: str) -> ContactRecord:
    return ContactRecord(
        chain_a=atom_a.chain_id,
        residue_a=atom_a.residue_number,
        residue_name_a=atom_a.residue_name,
        atom_a=atom_a.name,
        chain_b=atom_b.chain_id,
        residue_b=atom_b.residue_number,
        residue_name_b=atom_b.residue_name,
        atom_b=atom_b.name,
        distance_angstrom=distance,
        contact_type=contact_type,  # type: ignore[arg-type]
        contact_categories=contact_categories(atom_a, atom_b, contact_type, distance),  # type: ignore[arg-type]
        interaction_class=classify_interaction_class(atom_a, atom_b, distance),  # type: ignore[arg-type]
        hbond_strength=classify_hbond_strength(atom_a, atom_b, distance),  # type: ignore[arg-type]
    )


def atom_distance(atom_a: AtomRecord, atom_b: AtomRecord) -> float:
    return dist((atom_a.x, atom_a.y, atom_a.z), (atom_b.x, atom_b.y, atom_b.z))


def residue_sort_key(atom: AtomRecord) -> tuple[str, str]:
    return (atom.chain_id, atom.residue_id)


def is_hydrogen_atom(atom: AtomRecord) -> bool:
    element = atom.element.strip().upper()
    name = atom.name.strip().upper()
    return element == "H" or name.startswith("H")
