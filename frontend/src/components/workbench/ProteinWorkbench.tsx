"use client";

import { Database, Download, X, ServerCrash } from "lucide-react";
import { AnimatePresence, motion } from "framer-motion";
import React, { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { StructureViewer } from "@/components/viewer/StructureViewer";
import { BatchWorkspace } from "@/components/workbench/BatchWorkspace";
import { ChatWorkspace } from "@/components/workbench/ChatWorkspace";
import { CompareWorkspace } from "@/components/workbench/CompareWorkspace";
import { LigandsWorkspace } from "@/components/workbench/LigandsWorkspace";
import { ExploreSidebar } from "@/components/workbench/ExploreSidebar";
import { WorkbenchShell } from "@/components/workbench/WorkbenchShell";
import type { WorkbenchMode } from "@/components/workbench/TopNav";
import { PerformanceMonitor, logPerformanceMetric } from "@/components/debug/PerformanceMonitor";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { buildApiUrl, ensureBackendAwake, fetchWithRetry } from "@/lib/api";
import { getCompareSession, type CompareSessionEntry } from "@/lib/compareSession";
import {
  listSavedRuns,
  getSavedRun,
  saveRun,
  deleteSavedRun,
  makeRunId,
  runDisplayName,
  relativeTime,
  type SavedRunMeta,
  type SavedRun,
} from "@/lib/savedRuns";
import { contactsToCsv, ligandInteractionsToCsv, ligandMedchemReportToCsv } from "@/lib/csv";
import type {
  AlphaFoldAnalysisResponse,
  AnalysisResponse,
  ChainPairSummary,
  ChainSummary,
  ContactCategory,
  ContactRecord,
  ConfidenceSummary,
  InterfaceAnalysis,
  InterfaceResidue,
  InteractionSummary,
  LigandInteractionSummary,
  LigandSummary,
  PaeSummary,
  ResidueConfidence,
  RcsbAnalysisResponse,
  StructureMetadata,
  UniProtAnnotations,
  ViewerSelection,
} from "@/lib/types";

const EXAMPLE_FILE = "/sample.pdb";
const TIMING_HEADER = "X-ProteinIO-Timing";
const APP_VERSION = "0.1.0";
const EMPTY_RESIDUE_CONFIDENCES: ResidueConfidence[] = [];
type StructureFileFormat = "pdb" | "cif";
type ViewerColorMode = "structure" | "plddt";
type ContactFilter = "all" | ContactCategory | "low-confidence";
type ResultsTab = "overview" | "chains" | "ligands" | "contacts" | "confidence" | "pae" | "quality" | "methods" | "interfaces";
type InputSource = "upload" | "sample" | "rcsb" | "alphafold";
type WorkbenchError = {
  title: string;
  message: string;
  nextStep: string;
} | null;
type WorkbenchStatus = {
  label: string;
  detail: string;
} | null;
type ProvenanceRecord = {
  inputSource: InputSource;
  sourceId: string;
  fileName: string;
  fileFormat: string;
  parser: string;
  contactCutoffAngstrom: number;
  contactMethod: string;
  appVersion: string;
  analysisTimestamp: string;
  warnings: string[];
  paeProvided: boolean;
  structureKind: "experimental" | "predicted" | "uploaded coordinates";
};
type ExampleId = "sample" | "hemoglobin" | "ligand-bound" | "large-structure" | "alphafold" | "binder-target";
type ExampleCard = {
  id: ExampleId;
  title: string;
  source: string;
  description: string;
  tags: string[];
  hint: string;
  actionLabel: string;
};

const EXAMPLE_GALLERY: ExampleCard[] = [
  {
    id: "hemoglobin",
    title: "Hemoglobin",
    source: "RCSB 2HHB",
    description: "Classic multi-chain experimental structure for chain metadata and inter-chain contacts.",
    tags: ["RCSB", "experimental", "multi-chain"],
    hint: "Compare chain counts, heme ligands, and inter-chain contact categories.",
    actionLabel: "Load 2HHB",
  },
  {
    id: "ligand-bound",
    title: "Ligand-bound protein",
    source: "RCSB 1A3N",
    description: "Experimental structure useful for ligand interaction summaries and residue contact review.",
    tags: ["RCSB", "ligand", "contacts"],
    hint: "Open the Ligands tab and inspect closest contacts and distance buckets.",
    actionLabel: "Load 1A3N",
  },
  {
    id: "large-structure",
    title: "Large deposited structure",
    source: "RCSB 7K00",
    description: "Larger deposited coordinates for stress-testing loading, Mol* rendering, and summary tables.",
    tags: ["RCSB", "large", "performance"],
    hint: "Watch render responsiveness and use contact filters to narrow the table.",
    actionLabel: "Load 7K00",
  },
  {
    id: "alphafold",
    title: "AlphaFold prediction",
    source: "AlphaFold DB P69905",
    description: "Predicted hemoglobin alpha-chain model with pLDDT confidence coloring and contact warnings.",
    tags: ["AlphaFold", "pLDDT", "predicted"],
    hint: "Use Confidence, Quality, and low-confidence contact filters after analysis.",
    actionLabel: "Load P69905",
  },
  {
    id: "binder-target",
    title: "Binder–target interface",
    source: "RCSB 1PPE",
    description: "Trypsin bound to BPTI (pancreatic trypsin inhibitor). A textbook 2-chain protease–inhibitor complex with a tight, well-characterised interface.",
    tags: ["RCSB", "interface", "protein-protein"],
    hint: "Open the Interfaces tab, expand the chain pair, and inspect the contact map and residue list.",
    actionLabel: "Load 1PPE",
  },
];

const PUBLIC_STRUCTURE_CACHE_KEY = "pio_public_structure_cache_v5";
const WORKBENCH_PREFERENCES_KEY = "pio_workbench_preferences_v1";
const LEGACY_CACHE_KEY = "pio_cache_v1";

interface PublicStructureCache {
  version: 5;
  source: "rcsb" | "alphafold";
  structureText: string;
  structureFormat: StructureFileFormat;
  fileName: string;
  pdbId: string;
  uniprotId: string;
  analysis: AnalysisResponse;
  cutoff: number;
  savedAt: string;
}

interface WorkbenchPreferences {
  resultsTab: ResultsTab;
  tabStripScrollLeft?: number;
  workbenchMode: WorkbenchMode;
}

function savePublicStructureCache(entry: PublicStructureCache) {
  try {
    localStorage.setItem(PUBLIC_STRUCTURE_CACHE_KEY, JSON.stringify(entry));
  } catch {
    // QuotaExceededError for very large structures — silently skip
  }
}

function parsePublicStructureCache(raw: string | null): PublicStructureCache | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as PublicStructureCache;
    if (
      parsed.version !== 5 ||
      (parsed.source !== "rcsb" && parsed.source !== "alphafold") ||
      !parsed.structureText ||
      !parsed.analysis
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function parseWorkbenchPreferences(raw: string | null): WorkbenchPreferences {
  const defaults: WorkbenchPreferences = {
    resultsTab: "overview",
    workbenchMode: "explore",
    tabStripScrollLeft: 0,
  };
  if (!raw) return defaults;
  try {
    const parsed = JSON.parse(raw) as Partial<WorkbenchPreferences>;
    return {
      resultsTab: parsed.resultsTab ?? defaults.resultsTab,
      workbenchMode: parsed.workbenchMode ?? defaults.workbenchMode,
      tabStripScrollLeft: parsed.tabStripScrollLeft ?? defaults.tabStripScrollLeft,
    };
  } catch {
    return defaults;
  }
}

function saveWorkbenchPreferences(entry: WorkbenchPreferences) {
  try {
    localStorage.setItem(WORKBENCH_PREFERENCES_KEY, JSON.stringify(entry));
  } catch {
    // Preference persistence is optional.
  }
}

function subscribeToLocalStorageSnapshot() {
  // Storage is read once after hydration. Same-tab writes already update local state,
  // and cross-tab preference changes should not remount an active local upload.
  return () => undefined;
}

function getPublicCacheSnapshot() {
  return localStorage.getItem(PUBLIC_STRUCTURE_CACHE_KEY);
}

function getPreferencesSnapshot() {
  return localStorage.getItem(WORKBENCH_PREFERENCES_KEY) ?? "null";
}

function getServerSnapshot() {
  return null;
}

export function ProteinWorkbench() {
  const cacheSnapshot = useSyncExternalStore(subscribeToLocalStorageSnapshot, getPublicCacheSnapshot, getServerSnapshot);
  const preferencesSnapshot = useSyncExternalStore(subscribeToLocalStorageSnapshot, getPreferencesSnapshot, getServerSnapshot);
  const initialCache = useMemo(() => parsePublicStructureCache(cacheSnapshot), [cacheSnapshot]);
  const initialPreferences = useMemo(
    () => parseWorkbenchPreferences(preferencesSnapshot),
    [preferencesSnapshot],
  );
  // Local workspace mode: if no public cache, auto-restore the most recently saved run
  const initialSavedRun = useMemo(() => {
    if (initialCache) return null;
    const runs = listSavedRuns();
    if (!runs.length) return null;
    return getSavedRun(runs[0].id);
  }, [initialCache]);

  useEffect(() => {
    localStorage.removeItem(LEGACY_CACHE_KEY);
  }, []);

  const stateKey = initialCache
    ? `${initialCache.savedAt}:${preferencesSnapshot ?? "defaults"}`
    : initialSavedRun
      ? `saved:${initialSavedRun.id}:${preferencesSnapshot ?? "defaults"}`
      : `empty:${preferencesSnapshot ?? "defaults"}`;

  return (
    <ProteinWorkbenchState
      key={stateKey}
      initialCache={initialCache}
      initialSavedRun={initialSavedRun}
      initialPreferences={initialPreferences}
      preferencesHydrated={preferencesSnapshot !== null}
    />
  );
}

function ProteinWorkbenchState({
  initialCache,
  initialSavedRun,
  initialPreferences,
  preferencesHydrated,
}: {
  initialCache: PublicStructureCache | null;
  initialSavedRun: SavedRun | null;
  initialPreferences: WorkbenchPreferences;
  preferencesHydrated: boolean;
}) {
  // Prefer public cache, then saved run for initial hydration
  const seed = initialCache ?? initialSavedRun;
  const [mode, setMode] = useState<WorkbenchMode>(initialPreferences.workbenchMode);
  const [fileName, setFileName] = useState<string>(seed?.fileName ?? "");
  const [structureText, setStructureText] = useState(seed?.structureText ?? "");
  const [structureFormat, setStructureFormat] = useState<StructureFileFormat>(
    seed?.structureFormat ?? "pdb",
  );
  const [paeFileName, setPaeFileName] = useState("");
  const [paeText, setPaeText] = useState("");
  const [sidecarFile, setSidecarFile] = useState<File | null>(null);
  const [pdbId, setPdbId] = useState(initialCache?.pdbId ?? initialSavedRun?.pdbId ?? "");
  const [uniprotId, setUniprotId] = useState(initialCache?.uniprotId ?? initialSavedRun?.uniprotId ?? "");
  const [cutoff, setCutoff] = useState(seed?.cutoff ?? 4.0);
  const [analysis, setAnalysis] = useState<AnalysisResponse | null>(seed?.analysis ?? null);
  const [selection, setSelection] = useState<ViewerSelection | null>(null);
  const viewerColumnRef = useRef<HTMLDivElement | null>(null);
  const [viewerColorMode, setViewerColorMode] = useState<ViewerColorMode>(
    seed?.analysis?.confidence ? "plddt" : "structure",
  );
  const [contactFilter, setContactFilter] = useState<ContactFilter>("all");
  const [resultsTab, setResultsTab] = useState<ResultsTab>(initialPreferences.resultsTab);
  const resultsColumnRef = useRef<HTMLDivElement | null>(null);
  const [initialTabStripScrollLeft] = useState(initialPreferences.tabStripScrollLeft ?? 0);
  const tabStripScrollLeftRef = useRef(initialTabStripScrollLeft);
  const [inputSource, setInputSource] = useState<InputSource>(
    initialCache?.source ?? initialSavedRun?.source ?? "upload",
  );
  const [analysisTimestamp, setAnalysisTimestamp] = useState<string | null>(
    seed?.savedAt ?? null,
  );
  const [error, setError] = useState<WorkbenchError>(null);
  const [status, setStatus] = useState<WorkbenchStatus>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isRcsbLoading, setIsRcsbLoading] = useState(false);
  const [isAlphaFoldLoading, setIsAlphaFoldLoading] = useState(false);
  const [savedRuns, setSavedRuns] = useState<SavedRunMeta[]>(() => listSavedRuns());

  // Performance monitoring (private - only visible with ?debug=true)
  const [showPerfMonitor, setShowPerfMonitor] = useState(false);

  useEffect(() => {
    // Check for ?debug=true in URL or localStorage
    const params = new URLSearchParams(window.location.search);
    const debugEnabled = params.get("debug") === "true" || localStorage.getItem("pio_debug_mode") === "true";

    if (debugEnabled) {
      setShowPerfMonitor(true);
      localStorage.setItem("pio_debug_mode", "true");
    }
  }, []);

  // Persist the active results tab whenever it changes so reload restores it
  useEffect(() => {
    if (!preferencesHydrated) return;
    saveWorkbenchPreferences({
      resultsTab,
      workbenchMode: mode,
      tabStripScrollLeft: tabStripScrollLeftRef.current,
    });
  }, [mode, preferencesHydrated, resultsTab]);

  // Persist the active workbench mode (Explore / Report / Compare)
  const isLg = useMediaQuery("(min-width: 1024px)");
  const [sidebarOpen, setSidebarOpen] = useState(false);

  useEffect(() => {
    if (isLg) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setSidebarOpen(false);
    }
  }, [isLg]);

  useEffect(() => {
    if (resultsColumnRef.current) resultsColumnRef.current.scrollTop = 0;
  }, [resultsTab]);

  function handleSaveRun() {
    if (!analysis) return;
    const id = makeRunId();
    const name = runDisplayName({ source: inputSource === "sample" ? "upload" : inputSource, fileName, pdbId, uniprotId });
    const run: SavedRun = {
      id,
      name,
      source: inputSource === "sample" ? "upload" : inputSource,
      savedAt: new Date().toISOString(),
      cutoff,
      hasStructureText: true,
      summary: {
        chain_count: analysis.summary.chain_count,
        residue_count: analysis.summary.residue_count,
        contact_count: analysis.summary.contact_count,
        ligand_count: analysis.summary.ligand_count,
      },
      hasConfidence: analysis.confidence != null,
      fileName,
      pdbId,
      uniprotId,
      structureText,
      structureFormat,
      analysis,
    };
    saveRun(run);
    setSavedRuns(listSavedRuns());
  }

  function handleLoadRun(id: string) {
    const run = getSavedRun(id);
    if (!run) return;
    setFileName(run.fileName);
    setStructureText(run.structureText);
    setStructureFormat(run.structureFormat);
    setPdbId(run.pdbId);
    setUniprotId(run.uniprotId);
    setCutoff(run.cutoff);
    setAnalysis(run.analysis);
    setInputSource(run.source);
    setAnalysisTimestamp(run.savedAt);
    setError(null);
    setViewerColorMode(run.analysis.confidence ? "plddt" : "structure");
    setMode("explore");
    setSidebarOpen(false);
  }

  function handleDeleteRun(id: string) {
    deleteSavedRun(id);
    setSavedRuns(listSavedRuns());
  }

  const hasStructure = structureText.trim().length > 0;
  const contacts = useMemo(() => analysis?.contacts ?? [], [analysis]);
  const residueConfidences = analysis?.residue_confidences ?? EMPTY_RESIDUE_CONFIDENCES;
  const confidenceByResidue = useMemo(() => buildConfidenceLookup(residueConfidences), [residueConfidences]);
  const confidenceAwareContacts = useMemo(
    () => contacts.map((contact) => enrichContactConfidence(contact, confidenceByResidue)),
    [confidenceByResidue, contacts],
  );
  const hasContactConfidence = residueConfidences.length > 0;
  const lowConfidenceContactCount = useMemo(
    () => confidenceAwareContacts.filter((contact) => contact.confidence_warning).length,
    [confidenceAwareContacts],
  );
  const filteredContacts = useMemo(
    () =>
      contactFilter === "all"
        ? confidenceAwareContacts
        : contactFilter === "low-confidence"
          ? confidenceAwareContacts.filter((contact) => contact.confidence_warning)
          : confidenceAwareContacts.filter((contact) => contact.contact_categories.includes(contactFilter)),
    [confidenceAwareContacts, contactFilter],
  );
  const filteredContactPreview = useMemo(() => filteredContacts.slice(0, 80), [filteredContacts]);
  const provenance = useMemo(
    () =>
      analysis
        ? buildProvenanceRecord({
            analysis,
            inputSource,
            fileName,
            structureFormat,
            cutoff,
            analysisTimestamp,
            paeFileName,
          })
        : null,
    [analysis, analysisTimestamp, cutoff, fileName, inputSource, paeFileName, structureFormat],
  );

  async function handleFile(file: File) {
    const timingStarted = performance.now();
    setError(null);
    setStatus({ label: "Reading structure file", detail: "Loading local coordinates into the browser." });
    if (!isStructureFile(file.name)) {
      setStatus(null);
      setError({
        title: "Unsupported structure file",
        message: `${file.name} is not a supported structure file.`,
        nextStep: "Choose a plain-text .pdb, .cif, or .mmcif file.",
      });
      return;
    }
    setAnalysis(null);
    setAnalysisTimestamp(null);
    setSelection(null);
    setViewerColorMode("structure");
    setContactFilter("all");
    setResultsTab("overview");
    setPaeFileName("");
    setPaeText("");
    setSidecarFile(null);
    setFileName(file.name);
    setStructureFormat(formatFromFileName(file.name));
    setInputSource("upload");
    try {
      const text = await file.text();
      setStructureText(text);
      logTiming("file upload read", timingStarted, {
        fileName: file.name,
        bytes: file.size,
        characters: text.length,
      });
    } catch {
      setError({
        title: "Could not read structure file",
        message: `The browser could not read ${file.name}.`,
        nextStep: "Try the file again, or export a fresh PDB/mmCIF copy from the source database.",
      });
    } finally {
      setStatus(null);
    }
  }

  async function loadExample() {
    const timingStarted = performance.now();
    setError(null);
    setStatus({ label: "Loading bundled sample", detail: "Fetching the local demo PDB file." });
    setAnalysis(null);
    setAnalysisTimestamp(null);
    setSelection(null);
    setViewerColorMode("structure");
    setContactFilter("all");
    setResultsTab("overview");
    setPaeFileName("");
    setPaeText("");
    setSidecarFile(null);
    const fetchStarted = performance.now();
    try {
      const response = await fetch(EXAMPLE_FILE);
      if (!response.ok) {
        throw new Error(`Sample returned status ${response.status}.`);
      }
      const fetchMs = elapsedMs(fetchStarted);
      const textStarted = performance.now();
      const text = await response.text();
      const textMs = elapsedMs(textStarted);
      setFileName("sample.pdb");
      setStructureText(text);
      setStructureFormat("pdb");
      setInputSource("sample");
      logTiming("sample load", timingStarted, {
        fetch_ms: fetchMs,
        response_text_ms: textMs,
        bytes: text.length,
      });
    } catch (caught) {
      setError({
        title: "Could not load sample",
        message: caught instanceof Error ? caught.message : "The bundled sample could not be loaded.",
        nextStep: "Try uploading a local PDB/mmCIF file or fetching an RCSB entry.",
      });
    } finally {
      setStatus(null);
    }
  }

  async function handlePaeFile(file: File) {
    const fname = file.name.toLowerCase();
    const isNpz = fname.endsWith(".npz");
    const isJson = fname.endsWith(".json");

    if (!isJson && !isNpz) {
      setError({
        title: "Unsupported confidence file",
        message: `${file.name} must be a .json (AlphaFold PAE, Boltz confidence) or .npz (Chai scores) file.`,
        nextStep: "Choose the appropriate confidence sidecar file, or continue without one.",
      });
      return;
    }

    setError(null);
    setStatus({ label: "Reading confidence sidecar", detail: isNpz ? "Chai .npz scores file." : "JSON confidence / PAE sidecar." });
    setAnalysis(null);
    setAnalysisTimestamp(null);
    setSelection(null);
    setContactFilter("all");
    setResultsTab("overview");

    try {
      if (isJson) {
        const text = await file.text();
        JSON.parse(text);
        setPaeFileName(file.name);
        setPaeText(text);
        setSidecarFile(null);
      } else {
        // .npz — keep as raw File, don't try to read as text
        setSidecarFile(file);
        setPaeFileName(file.name);
        setPaeText("");
      }
    } catch (caught) {
      setError({
        title: "Invalid confidence sidecar",
        message: caught instanceof Error ? caught.message : "The sidecar file could not be read.",
        nextStep: "Use the confidence JSON or .npz file from your Boltz/Chai/AlphaFold run.",
      });
    } finally {
      setStatus(null);
    }
  }

  async function analyzeStructure() {
    if (!hasStructure) {
      setError({
        title: "No structure loaded",
        message: "There are no coordinates to analyze yet.",
        nextStep: "Upload a .pdb/.cif/.mmcif file, load the sample, or fetch a structure by ID.",
      });
      return;
    }

    setIsLoading(true);
    setError(null);
    setStatus({ label: "Analyzing structure", detail: "Sending coordinates to the backend contact pipeline." });

    // Wake up backend if cold (Render free tier)
    await ensureBackendAwake(() => {
      setStatus({
        label: "Waking up server",
        detail: "Backend is cold starting. This takes ~30 seconds on first use...",
      });
    });

    try {
      const timingStarted = performance.now();
      const formStarted = performance.now();
      const formData = new FormData();
      formData.append(
        "file",
        new File([structureText], fileName || defaultUploadName(structureFormat), {
          type: contentTypeForFormat(structureFormat),
        }),
      );
      if (sidecarFile) {
        // Chai .npz — send as raw binary
        formData.append("confidence_file", sidecarFile, sidecarFile.name);
      } else if (paeText.trim()) {
        // JSON sidecar (AlphaFold PAE, Boltz confidence, or generic)
        formData.append(
          "confidence_file",
          new File([paeText], paeFileName || "confidence.json", { type: "application/json" }),
        );
      }
      formData.append("cutoff_angstrom", String(cutoff));
      const form_ms = elapsedMs(formStarted);

      const requestStarted = performance.now();
      const response = await fetchWithRetry(buildApiUrl("/api/analyze"), {
        method: "POST",
        body: formData,
        onRetry: (attempt) => {
          setStatus({
            label: "Server is waking up",
            detail: `Free tier cold start detected. Retrying (${attempt}/2)...`,
          });
        },
      });
      const request_ms = elapsedMs(requestStarted);

      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { detail?: string } | null;
        throw new Error(body?.detail ?? `Analysis failed with status ${response.status}.`);
      }

      const parseStarted = performance.now();
      const nextAnalysis = (await response.json()) as AnalysisResponse;
      const response_json_ms = elapsedMs(parseStarted);
      setAnalysis(nextAnalysis);
      setAnalysisTimestamp(new Date().toISOString());
      setSelection(null);
      setViewerColorMode(nextAnalysis.confidence ? "plddt" : "structure");
      setContactFilter("all");
      setResultsTab("overview");
      logTiming("analysis request", timingStarted, {
        form_ms,
        request_ms,
        response_json_ms,
        backend: response.headers.get(TIMING_HEADER) ?? "not exposed",
        atoms: nextAnalysis.summary.atom_count,
        residues: nextAnalysis.summary.residue_count,
        contacts: nextAnalysis.summary.contact_count,
      });
    } catch (caught) {
      setError({
        title: "Analysis failed",
        message: caught instanceof Error ? caught.message : "The backend could not analyze this structure.",
        nextStep: "Confirm the file is valid PDB/mmCIF text, try a 3-5 A cutoff, or use an RCSB/AlphaFold fetch.",
      });
    } finally {
      setIsLoading(false);
      setStatus(null);
    }
  }

  async function fetchRcsbStructure(targetPdbId = pdbId) {
    const normalizedPdbId = targetPdbId.trim();
    if (!/^[a-zA-Z0-9]{4}$/.test(normalizedPdbId)) {
      setError({
        title: "Invalid PDB ID",
        message: "RCSB PDB IDs must be exactly 4 letters or numbers.",
        nextStep: "Enter an ID like 2HHB, 1A3N, or 7K00.",
      });
      return;
    }

    setIsRcsbLoading(true);
    setError(null);
    setStatus({ label: "Fetching RCSB entry", detail: `Downloading and analyzing ${normalizedPdbId.toUpperCase()} as mmCIF.` });
    setAnalysis(null);
    setAnalysisTimestamp(null);
    setSelection(null);
    setViewerColorMode("structure");
    setContactFilter("all");
    setResultsTab("overview");

    // Wake up backend if cold (Render free tier)
    await ensureBackendAwake(() => {
      setStatus({
        label: "Waking up server",
        detail: "Backend is cold starting. This takes ~30 seconds on first use...",
      });
    });

    try {
      const timingStarted = performance.now();
      const requestStarted = performance.now();
      const response = await fetchWithRetry(
        buildApiUrl(`/api/rcsb/${encodeURIComponent(normalizedPdbId)}/analyze?cutoff_angstrom=${cutoff}`),
        {
          onRetry: (attempt) => {
            setStatus({
              label: "Server is waking up",
              detail: `Free tier cold start detected. Retrying (${attempt}/2)...`,
            });
          },
        },
      );
      const request_ms = elapsedMs(requestStarted);

      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { detail?: string } | null;
        throw new Error(body?.detail ?? `RCSB fetch failed with status ${response.status}.`);
      }

      const parseStarted = performance.now();
      const payload = (await response.json()) as RcsbAnalysisResponse;
      const response_json_ms = elapsedMs(parseStarted);

      setPdbId(normalizedPdbId.toUpperCase());
      setFileName(payload.filename);
      setStructureText(payload.structure_text);
      setStructureFormat(payload.structure_format);
      setAnalysis(payload.analysis);
      setAnalysisTimestamp(new Date().toISOString());
      setInputSource("rcsb");
      setSelection(null);
      setViewerColorMode(payload.analysis.confidence ? "plddt" : "structure");
      setContactFilter("all");
      setResultsTab("overview");
      savePublicStructureCache({
        version: 5,
        source: "rcsb",
        structureText: payload.structure_text,
        structureFormat: payload.structure_format,
        fileName: payload.filename,
        pdbId: normalizedPdbId.toUpperCase(),
        uniprotId: "",
        analysis: payload.analysis,
        cutoff,
        savedAt: new Date().toISOString(),
      });
      logTiming("rcsb fetch analysis", timingStarted, {
        request_ms,
        response_json_ms,
        backend: response.headers.get(TIMING_HEADER) ?? "not exposed",
        pdb_id: payload.analysis.metadata?.pdb_id ?? normalizedPdbId.toUpperCase(),
        bytes: payload.structure_text.length,
        contacts: payload.analysis.summary.contact_count,
      });
    } catch (caught) {
      setError({
        title: "RCSB fetch failed",
        message: caught instanceof Error ? caught.message : "The RCSB entry could not be fetched.",
        nextStep: "Check the PDB ID, try a current replacement entry, or upload the structure file directly.",
      });
    } finally {
      setIsRcsbLoading(false);
      setStatus(null);
    }
  }

  async function fetchAlphaFoldStructure(targetUniprotId = uniprotId) {
    const normalizedUniprotId = targetUniprotId.trim();
    if (!/^[a-zA-Z0-9]{6,10}$/.test(normalizedUniprotId)) {
      setError({
        title: "Invalid UniProt accession",
        message: "AlphaFold DB fetch expects a UniProt accession.",
        nextStep: "Enter an accession like P69905 or P68871.",
      });
      return;
    }

    setIsAlphaFoldLoading(true);
    setError(null);
    setStatus({
      label: "Fetching AlphaFold model",
      detail: `Downloading and analyzing the predicted model for ${normalizedUniprotId.toUpperCase()}.`,
    });
    setAnalysis(null);
    setAnalysisTimestamp(null);
    setSelection(null);
    setViewerColorMode("structure");
    setContactFilter("all");
    setResultsTab("overview");

    // Wake up backend if cold (Render free tier)
    await ensureBackendAwake(() => {
      setStatus({
        label: "Waking up server",
        detail: "Backend is cold starting. This takes ~30 seconds on first use...",
      });
    });

    try {
      const timingStarted = performance.now();
      const requestStarted = performance.now();
      const response = await fetchWithRetry(
        buildApiUrl(`/api/alphafold/${encodeURIComponent(normalizedUniprotId)}/analyze?cutoff_angstrom=${cutoff}`),
        {
          onRetry: (attempt) => {
            setStatus({
              label: "Server is waking up",
              detail: `Free tier cold start detected. Retrying (${attempt}/2)...`,
            });
          },
        },
      );
      const request_ms = elapsedMs(requestStarted);

      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as { detail?: string } | null;
        throw new Error(body?.detail ?? `AlphaFold DB fetch failed with status ${response.status}.`);
      }

      const parseStarted = performance.now();
      const payload = (await response.json()) as AlphaFoldAnalysisResponse;
      const response_json_ms = elapsedMs(parseStarted);

      setUniprotId(normalizedUniprotId.toUpperCase());
      setFileName(payload.filename);
      setStructureText(payload.structure_text);
      setStructureFormat(payload.structure_format);
      setAnalysis(payload.analysis);
      setAnalysisTimestamp(new Date().toISOString());
      setInputSource("alphafold");
      setSelection(null);
      setViewerColorMode(payload.analysis.confidence ? "plddt" : "structure");
      setContactFilter("all");
      setResultsTab("overview");
      savePublicStructureCache({
        version: 5,
        source: "alphafold",
        structureText: payload.structure_text,
        structureFormat: payload.structure_format,
        fileName: payload.filename,
        pdbId: "",
        uniprotId: normalizedUniprotId.toUpperCase(),
        analysis: payload.analysis,
        cutoff,
        savedAt: new Date().toISOString(),
      });
      logTiming("alphafold fetch analysis", timingStarted, {
        request_ms,
        response_json_ms,
        backend: response.headers.get(TIMING_HEADER) ?? "not exposed",
        uniprot_id: payload.analysis.metadata?.uniprot_id ?? normalizedUniprotId.toUpperCase(),
        bytes: payload.structure_text.length,
        contacts: payload.analysis.summary.contact_count,
      });
    } catch (caught) {
      setError({
        title: "AlphaFold DB fetch failed",
        message: caught instanceof Error ? caught.message : "The AlphaFold DB model could not be fetched.",
        nextStep: "Check the UniProt accession, or upload an AlphaFold PDB/mmCIF file directly.",
      });
    } finally {
      setIsAlphaFoldLoading(false);
      setStatus(null);
    }
  }

  function loadGalleryExample(exampleId: ExampleId) {
    if (exampleId === "sample") {
      void loadExample();
      return;
    }
    if (exampleId === "hemoglobin") {
      void fetchRcsbStructure("2HHB");
      return;
    }
    if (exampleId === "ligand-bound") {
      void fetchRcsbStructure("1A3N");
      return;
    }
    if (exampleId === "large-structure") {
      void fetchRcsbStructure("7K00");
      return;
    }
    if (exampleId === "alphafold") {
      void fetchAlphaFoldStructure("P69905");
      return;
    }
    if (exampleId === "binder-target") {
      void fetchRcsbStructure("1PPE");
    }
  }

  function reset() {
    localStorage.removeItem(PUBLIC_STRUCTURE_CACHE_KEY);
    localStorage.removeItem(WORKBENCH_PREFERENCES_KEY);
    localStorage.removeItem(LEGACY_CACHE_KEY);
    setFileName("");
    setStructureText("");
    setStructureFormat("pdb");
    setPdbId("");
    setUniprotId("");
    setPaeFileName("");
    setPaeText("");
    setSidecarFile(null);
    setAnalysis(null);
    setAnalysisTimestamp(null);
    setSelection(null);
    setViewerColorMode("structure");
    setContactFilter("all");
    setResultsTab("overview");
    setError(null);
    setStatus(null);
    setCutoff(4.0);
  }

  function exportCsv() {
    if (!contacts.length) {
      return;
    }

    downloadCsv(contactsToCsv(confidenceAwareContacts), `${baseExportName(fileName) || "contacts"}-contacts.csv`);
  }

  function exportAnalysisJson() {
    if (!analysis) {
      return;
    }

    const payload = {
      generated_at: new Date().toISOString(),
      app_version: APP_VERSION,
      provenance,
      analysis: {
        ...analysis,
        contacts: confidenceAwareContacts,
      },
    };
    downloadText(
      JSON.stringify(payload, null, 2),
      `${baseExportName(fileName) || "analysis"}-analysis.json`,
      "application/json;charset=utf-8",
    );
  }

  function exportLigandCsv() {
    const ligandInteractions = analysis?.ligand_interactions ?? [];
    if (!ligandInteractions.length) {
      return;
    }

    downloadCsv(
      ligandInteractionsToCsv(ligandInteractions),
      `${baseExportName(fileName) || "ligands"}-ligand-interactions.csv`,
    );
  }

  function exportSingleLigandCsv(ligandInteraction: LigandInteractionSummary) {
    downloadCsv(
      ligandInteractionsToCsv([ligandInteraction]),
      `${baseExportName(fileName) || "ligand"}-${ligandInteraction.name}-${ligandInteraction.chain_id}-${ligandInteraction.residue_number}.csv`,
    );
  }

  const isAnyLoading = isLoading || isRcsbLoading || isAlphaFoldLoading;
  const viewerStatusLabel = isRcsbLoading
    ? "Fetching from RCSB…"
    : isAlphaFoldLoading
      ? "Fetching from AlphaFold…"
      : isLoading
        ? "Analyzing…"
        : null;

  return (
    <>
      {/* SVG filter for the loading blob */}
      <svg className="absolute h-0 w-0 overflow-hidden" aria-hidden="true">
        <defs>
          <filter id="goo">
            <feGaussianBlur in="SourceGraphic" stdDeviation="7" result="blur" />
            <feColorMatrix
              in="blur"
              mode="matrix"
              values="1 0 0 0 0  0 1 0 0 0  0 0 1 0 0  0 0 0 20 -9"
              result="goo"
            />
            <feComposite in="SourceGraphic" in2="goo" operator="atop" />
          </filter>
        </defs>
      </svg>

    <WorkbenchShell
      mode={mode}
      onModeChange={setMode}
      onSidebarToggle={() => setSidebarOpen((o) => !o)}
    >
      <AnimatePresence mode="wait" initial={false}>
      {mode === "explore" ? (
        <motion.div
          key="explore"
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -6 }}
          transition={{ duration: 0.18, ease: "easeOut" }}
          className="wb-explore-grid min-w-0 rounded-[16px] border border-[var(--pio-line)] bg-transparent shadow-[0_2px_4px_rgba(17,22,16,0.06),0_12px_32px_rgba(17,22,16,0.10),0_1px_0px_rgba(17,22,16,0.04)]"
        >
          {/* Sidebar in grid — desktop only */}
          <div className="hidden lg:block">
          <ExploreSidebar
            fileName={fileName}
            paeFileName={paeFileName}
            structureFormat={structureFormat}
            analysis={analysis}
            metadata={analysis?.metadata ?? null}
            cutoff={cutoff}
            onCutoffChange={setCutoff}
            onStructureFile={(file) => void handleFile(file)}
            onPaeFile={(file) => void handlePaeFile(file)}
            onAnalyze={analyzeStructure}
            onLoadSample={() => void loadExample()}
            onReset={reset}
            hasStructure={hasStructure}
            isLoading={isLoading}
            pdbId={pdbId}
            onPdbIdChange={setPdbId}
            onFetchRcsb={() => fetchRcsbStructure()}
            isRcsbLoading={isRcsbLoading}
            uniprotId={uniprotId}
            onUniprotIdChange={setUniprotId}
            onFetchAlphaFold={() => fetchAlphaFoldStructure()}
            isAlphaFoldLoading={isAlphaFoldLoading}
            error={error}
            warnings={analysis?.warnings ?? []}
            savedRuns={savedRuns}
            onSaveRun={handleSaveRun}
            onLoadRun={handleLoadRun}
            onDeleteRun={handleDeleteRun}
          />
          </div>{/* end hidden lg:block sidebar wrapper */}

          {/* Viewer column — white background, columns shadow over it */}
          <div ref={viewerColumnRef} className="relative min-h-0 bg-white">
            <StructureViewer
              structureText={structureText}
              structureFormat={structureFormat}
              selection={selection}
              residueConfidences={residueConfidences}
              colorMode={viewerColorMode}
            />

            {/* Color mode toggle — absolute overlay, top-right */}
            {residueConfidences.length > 0 && (
              <div className="absolute right-3 top-3 z-10 inline-flex rounded-full border border-[rgba(20,20,15,0.14)] bg-[var(--pio-white)] p-[3px]">
                {(["structure", "plddt"] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setViewerColorMode(m)}
                    className={[
                      "rounded-full px-3 py-1 text-pio-xs font-semibold transition-colors",
                      viewerColorMode === m
                        ? "bg-[var(--pio-ink)] text-[var(--pio-white)]"
                        : "bg-transparent text-[var(--pio-graphite)] hover:text-[var(--pio-ink)]",
                    ].join(" ")}
                  >
                    {m === "plddt" ? "pLDDT" : "Structure"}
                  </button>
                ))}
              </div>
            )}

            {/* Selection pill — centered, only visible when something is selected */}
            <AnimatePresence>
              {selection && (
                <motion.div
                  key="selection-pill"
                  initial={{ y: 12, opacity: 0 }}
                  animate={{ y: 0, opacity: 1 }}
                  exit={{ y: 12, opacity: 0 }}
                  transition={{ duration: 0.18, ease: [0.32, 0.72, 0, 1] }}
                  className="absolute right-3 pointer-events-none"
                  style={{ top: residueConfidences.length > 0 ? 52 : 12 }}
                >
                  <div
                    className="pointer-events-auto inline-flex items-center gap-2"
                    style={{
                      background: "rgba(12,22,36,0.72)",
                      backdropFilter: "blur(14px)",
                      WebkitBackdropFilter: "blur(14px)",
                      borderRadius: 20,
                      padding: "7px 8px 7px 14px",
                    }}
                  >
                    <div>
                      <p className="text-pio-3xs" style={{ fontWeight: 700, color: "rgba(255,255,255,0.45)", letterSpacing: "0.12em", textTransform: "uppercase", lineHeight: 1, marginBottom: 3, whiteSpace: "nowrap" }}>Selected</p>
                      <p className="text-pio-base" style={{ fontWeight: 700, color: "#fff", lineHeight: 1, whiteSpace: "nowrap", maxWidth: 200, overflow: "hidden", textOverflow: "ellipsis" }}>{selection.label}</p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setSelection(null)}
                      style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 20, height: 20, flexShrink: 0, background: "rgba(255,255,255,0.12)", borderRadius: "50%", color: "rgba(255,255,255,0.70)", transition: "background 0.15s" }}
                      onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "rgba(255,255,255,0.22)"; }}
                      onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = "rgba(255,255,255,0.12)"; }}
                      title="Clear selection"
                    >
                      <X size={10} />
                    </button>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>

            {/* Floating ligand panel — desktop only (viewer too narrow on smaller screens) */}
            {isLg && (() => {
              const selLigand = selection?.kind === "ligand"
                ? (analysis?.ligands ?? []).find(l => l.name === selection.residueName && l.chain_id === selection.chainId && l.residue_number === selection.residueNumber) ?? null
                : null;
              const selInteraction = selection?.kind === "ligand"
                ? (analysis?.ligand_interactions ?? []).find(l => l.name === selection.residueName && l.chain_id === selection.chainId && l.residue_number === selection.residueNumber) ?? null
                : null;
              return (
                <AnimatePresence>
                  {selLigand ? (
                    <FloatingLigandPanel
                      ligand={selLigand}
                      interaction={selInteraction}
                      contacts={analysis?.contacts ?? []}
                      viewerRef={viewerColumnRef}
                      onClose={() => setSelection(null)}
                      onExport={(interaction) => exportSingleLigandCsv(interaction)}
                    />
                  ) : null}
                </AnimatePresence>
              );
            })()}

            {/* Loading overlay */}
            {isAnyLoading && <LoadingOverlay statusLabel={viewerStatusLabel} status={status} />}
          </div>

          {/* Results column — flex wrapper; scroll lives inside ResultsPanel */}
          <div className="relative z-[1] min-h-0 flex flex-col bg-[var(--pio-white)] border-t border-[var(--pio-line)] md:border-t-0 md:shadow-[-8px_0_24px_rgba(17,22,16,0.07)]">
            <ResultsPanel
              contentRef={resultsColumnRef}
              activeTab={resultsTab}
              onTabChange={setResultsTab}
              initialTabStripScrollLeft={initialTabStripScrollLeft}
              onTabStripScroll={(x) => {
                tabStripScrollLeftRef.current = x;
                saveWorkbenchPreferences({
                  resultsTab,
                  workbenchMode: mode,
                  tabStripScrollLeft: x,
                });
              }}
              analysis={analysis}
              chains={analysis?.chains ?? []}
              ligands={analysis?.ligands ?? []}
              contacts={filteredContactPreview}
              totalContactCount={filteredContacts.length}
              allContactCount={contacts.length}
              contactFilter={contactFilter}
              onContactFilterChange={setContactFilter}
              hasContactConfidence={hasContactConfidence}
              lowConfidenceContactCount={lowConfidenceContactCount}
              provenance={provenance}
              selection={selection}
              onChainSelect={(chain) =>
                setSelection({
                  kind: "chain",
                  chainId: chain.id,
                  label: `Chain ${chain.id}`,
                })
              }
              onLigandSelect={(ligand) =>
                setSelection({
                  kind: "ligand",
                  chainId: ligand.chain_id,
                  residueName: ligand.name,
                  residueNumber: ligand.residue_number,
                  label: `${ligand.name} ${ligand.chain_id}:${ligand.residue_number}`,
                })
              }
              onContactSelect={(contact) =>
                setSelection({
                  kind: "contact",
                  contact,
                  label: `${contact.chain_a}:${contact.residue_name_a}${contact.residue_a} - ${contact.chain_b}:${contact.residue_name_b}${contact.residue_b}`,
                })
              }
              residueConfidences={residueConfidences}
              viewerColorMode={viewerColorMode}
              onViewerColorModeChange={setViewerColorMode}
              onExportContacts={exportCsv}
              onExportLigands={exportLigandCsv}
              onLoadExample={loadGalleryExample}
            />
          </div>
        </motion.div>
      ) : mode === "report" ? (
        <motion.div
          key="report"
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -6 }}
          transition={{ duration: 0.18, ease: "easeOut" }}
          className="h-full"
        >
          <ReportWorkspace
            analysis={analysis}
            provenance={provenance}
            contacts={confidenceAwareContacts}
            savedRuns={savedRuns}
            onExportContacts={exportCsv}
            onExportLigands={exportLigandCsv}
            onExportAnalysisJson={exportAnalysisJson}
            onLoadSample={loadExample}
            onLoadRun={handleLoadRun}
            onFocusRcsb={() => {
              setMode("explore");
              window.requestAnimationFrame(() => document.getElementById("pdb-id")?.focus());
            }}
            onFocusAlphaFold={() => {
              setMode("explore");
              window.requestAnimationFrame(() => document.getElementById("uniprot-id")?.focus());
            }}
          />
        </motion.div>
      ) : mode === "ligands" ? (
        <motion.div
          key="ligands"
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -6 }}
          transition={{ duration: 0.18, ease: "easeOut" }}
          className="h-full p-4 overflow-hidden"
        >
          <LigandsWorkspace
            analysis={analysis}
            onFocusExplore={() => setMode("explore")}
          />
        </motion.div>
      ) : mode === "batch" ? (
        <motion.div
          key="batch"
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -6 }}
          transition={{ duration: 0.18, ease: "easeOut" }}
          className="h-full"
        >
          <BatchWorkspace />
        </motion.div>
      ) : mode === "chat" ? (
        <motion.div
          key="chat"
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -6 }}
          transition={{ duration: 0.18, ease: "easeOut" }}
          className="h-full"
        >
          <ChatWorkspace
            analysis={analysis}
            compareEntry={getCompareSession()}
            onFocusExplore={() => setMode("explore")}
          />
        </motion.div>
      ) : (
        <motion.div
          key="compare"
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -6 }}
          transition={{ duration: 0.18, ease: "easeOut" }}
          className="h-full"
        >
          <CompareWorkspace />
        </motion.div>
      )}
      </AnimatePresence>
    </WorkbenchShell>

    {/* Sidebar drawer — rendered outside WorkbenchShell so position:fixed works
        (Framer Motion transforms on the inner motion.div would otherwise contain it) */}
    <AnimatePresence>
      {!isLg && sidebarOpen && (
        <motion.div
          key="backdrop"
          className="wb-sidebar-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onClick={() => setSidebarOpen(false)}
        />
      )}
    </AnimatePresence>
    <AnimatePresence>
      {!isLg && sidebarOpen && (
        <motion.div
          key="drawer"
          className="wb-sidebar-drawer bg-[var(--pio-white)]"
          initial={{ x: "-100%" }}
          animate={{ x: 0 }}
          exit={{ x: "-100%" }}
          transition={{ type: "spring", damping: 28, stiffness: 280 }}
        >
          <div className="flex items-center justify-between border-b border-[rgba(20,20,15,0.08)] px-4 py-3">
            <span className="text-pio-base font-semibold text-[var(--pio-ink)]">Load Structure</span>
            <button
              type="button"
              onClick={() => setSidebarOpen(false)}
              className="flex h-7 w-7 items-center justify-center rounded-full hover:bg-[rgba(20,20,15,0.06)] text-[var(--pio-graphite)]"
            >
              <X size={14} />
            </button>
          </div>
          <ExploreSidebar
            fileName={fileName}
            paeFileName={paeFileName}
            structureFormat={structureFormat}
            analysis={analysis}
            metadata={analysis?.metadata ?? null}
            cutoff={cutoff}
            onCutoffChange={setCutoff}
            onStructureFile={(file) => { void handleFile(file); setSidebarOpen(false); }}
            onPaeFile={(file) => void handlePaeFile(file)}
            onAnalyze={analyzeStructure}
            onLoadSample={() => { void loadExample(); setSidebarOpen(false); }}
            onReset={reset}
            hasStructure={hasStructure}
            isLoading={isLoading}
            pdbId={pdbId}
            onPdbIdChange={setPdbId}
            onFetchRcsb={() => { fetchRcsbStructure(); setSidebarOpen(false); }}
            isRcsbLoading={isRcsbLoading}
            uniprotId={uniprotId}
            onUniprotIdChange={setUniprotId}
            onFetchAlphaFold={() => { fetchAlphaFoldStructure(); setSidebarOpen(false); }}
            isAlphaFoldLoading={isAlphaFoldLoading}
            error={error}
            warnings={analysis?.warnings ?? []}
            savedRuns={savedRuns}
            onSaveRun={handleSaveRun}
            onLoadRun={handleLoadRun}
            onDeleteRun={handleDeleteRun}
          />
        </motion.div>
      )}
    </AnimatePresence>

    {/* Performance Monitor (private - only visible with ?debug=true) */}
    {showPerfMonitor && (
      <PerformanceMonitor
        onClose={() => {
          setShowPerfMonitor(false);
          localStorage.removeItem("pio_debug_mode");
        }}
      />
    )}

    </>
  );
}

const LOADING_LINES = [
  "Parsing structure…",
  "Computing contacts…",
  "Building interaction graph…",
  "Mapping ligands…",
  "Finalising analysis…",
];

function LoadingOverlay({ statusLabel, status }: { statusLabel: string | null; status: WorkbenchStatus }) {
  const [lineIndex, setLineIndex] = useState(0);

  useEffect(() => {
    const id = setInterval(() => {
      setLineIndex((i) => (i + 1) % LOADING_LINES.length);
    }, 1400);
    return () => clearInterval(id);
  }, []);

  const isColdStart = status?.label === "Waking up server" || status?.label === "Server is waking up";

  const headline = statusLabel === "Fetching from RCSB…" || statusLabel === "Fetching from AlphaFold…"
    ? "Fetching! Hold on tight…"
    : statusLabel === "Analyzing…"
      ? "Analyzing structure…"
      : LOADING_LINES[lineIndex];

  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center bg-white">
      <p className="text-pio-4xl font-semibold text-[#14140f] tracking-tight">
        {headline}
      </p>
      <p className="mt-2 text-sm text-[#6b6f63]">
        {isColdStart ? "Backend is waking up (cold start)…" : "This might take a minute."}
      </p>

      {/* Cold start indicator */}
      {isColdStart && (
        <div className="mt-6 flex flex-col items-center gap-3 px-6 py-4 rounded-[12px] bg-[var(--pio-amber-pale)] border border-[var(--pio-amber-deep)]/20 max-w-md shadow-sm">
          <div className="flex items-center gap-2.5">
            <ServerCrash className="h-4 w-4 text-[var(--pio-amber-deep)] animate-pulse" />
            <p className="text-sm font-semibold text-[var(--pio-amber-deep)]">Backend Cold Start</p>
          </div>
          <p className="text-xs text-[#6b6f63] text-center leading-relaxed">
            The server was asleep and is waking up. This takes ~30 seconds on first use.
            <br />
            <span className="font-medium">Your structure will load automatically when ready.</span>
          </p>
        </div>
      )}
    </div>
  );
}

function tagBackground(tag: string): string {
  const t = tag.toLowerCase();
  if (t === "ligand" || t === "contacts" || t === "experimental" || t === "multi-chain" || t === "predicted" || t === "plddt" || t === "performance" || t === "starter" || t === "interface" || t === "protein-protein") return "var(--pio-green-pale)";
  return "var(--pio-blue-pale)";
}

function tagColor(tag: string): string {
  const t = tag.toLowerCase();
  if (t === "ligand" || t === "contacts" || t === "experimental" || t === "multi-chain" || t === "predicted" || t === "plddt" || t === "performance" || t === "starter" || t === "interface" || t === "protein-protein") return "var(--pio-green-deep)";
  return "var(--pio-blue-deep)";
}

function ResultsPanel({
  activeTab,
  onTabChange,
  analysis,
  chains,
  ligands,
  contacts,
  totalContactCount,
  allContactCount,
  contactFilter,
  onContactFilterChange,
  hasContactConfidence,
  lowConfidenceContactCount,
  provenance,
  selection,
  onChainSelect,
  onLigandSelect,
  onContactSelect,
  residueConfidences,
  viewerColorMode,
  onViewerColorModeChange,
  onExportContacts,
  onExportLigands,
  onLoadExample,
  initialTabStripScrollLeft,
  onTabStripScroll,
  contentRef,
}: {
  activeTab: ResultsTab;
  onTabChange: (tab: ResultsTab) => void;
  analysis: AnalysisResponse | null;
  chains: ChainSummary[];
  ligands: LigandSummary[];
  contacts: ContactRecord[];
  totalContactCount: number;
  allContactCount: number;
  contactFilter: ContactFilter;
  onContactFilterChange: (filter: ContactFilter) => void;
  hasContactConfidence: boolean;
  lowConfidenceContactCount: number;
  provenance: ProvenanceRecord | null;
  selection: ViewerSelection | null;
  onChainSelect: (chain: ChainSummary) => void;
  onLigandSelect: (ligand: LigandSummary) => void;
  onContactSelect: (contact: ContactRecord) => void;
  residueConfidences: ResidueConfidence[];
  viewerColorMode: ViewerColorMode;
  onViewerColorModeChange: (mode: ViewerColorMode) => void;
  onExportContacts: () => void;
  onExportLigands: () => void;
  onLoadExample: (exampleId: ExampleId) => void;
  initialTabStripScrollLeft?: number;
  onTabStripScroll?: (x: number) => void;
  contentRef?: React.RefObject<HTMLDivElement | null>;
}) {
  const panelRef = useRef<HTMLElement | null>(null);
  const tabStripRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (tabStripRef.current && initialTabStripScrollLeft) {
      tabStripRef.current.scrollLeft = initialTabStripScrollLeft;
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const tabs: Array<{ id: ResultsTab; label: string; visible: boolean; count?: number }> = [
    { id: "overview", label: "Overview", visible: true },
    { id: "chains", label: "Chains", visible: true, count: analysis ? chains.length : undefined },
    { id: "ligands", label: "Ligands", visible: true, count: analysis ? ligands.length : undefined },
    { id: "contacts", label: "Contacts", visible: true, count: analysis ? allContactCount : undefined },
    { id: "interfaces", label: "Interfaces", visible: !!(analysis?.interface_analysis?.chain_pairs?.length), count: analysis?.interface_analysis?.chain_pairs?.length ?? undefined },
    { id: "confidence", label: "Confidence", visible: Boolean(analysis?.confidence) },
    { id: "pae", label: "PAE", visible: Boolean(analysis?.pae) },
    { id: "quality", label: "Quality", visible: Boolean(analysis) },
    { id: "methods", label: "Methods", visible: Boolean(analysis) },
  ];
  const visibleTabs = tabs.filter((tab) => tab.visible);
  const selectedTab = visibleTabs.some((tab) => tab.id === activeTab) ? activeTab : "overview";
  function preservePanelPosition(update: () => void) {
    const previousTop = panelRef.current?.getBoundingClientRect().top ?? null;
    update();
    window.requestAnimationFrame(() => {
      if (previousTop === null || !panelRef.current) {
        return;
      }
      const nextTop = panelRef.current.getBoundingClientRect().top;
      const delta = nextTop - previousTop;
      if (Math.abs(delta) > 1) {
        window.scrollBy({ top: delta, left: 0, behavior: "auto" });
      }
    });
  }

  if (!analysis) {
    return (
      <section ref={panelRef} className="min-w-0 flex flex-col h-full">
        <div ref={contentRef} className="flex-1 min-h-0 overflow-y-auto scrollbar-thin-panel">
          <EmptyWorkbenchState
            onLoadExample={onLoadExample}
          />
        </div>
        <div className="shrink-0 h-5" />
      </section>
    );
  }

  function TabButton({ tab }: { tab: { id: ResultsTab; label: string; count?: number } }) {
    const isActive = selectedTab === tab.id;
    return (
      <button
        key={tab.id}
        type="button"
        role="tab"
        aria-selected={isActive}
        onClick={() => preservePanelPosition(() => onTabChange(tab.id))}
        className={[
          "flex-1 min-w-max whitespace-nowrap text-center rounded-[12px] px-2 sm:px-3.5 py-[7px] text-pio-base font-semibold transition-colors",
          isActive
            ? "bg-[var(--pio-highlight)] text-[var(--pio-highlight-text)]"
            : "text-[var(--pio-highlight)] opacity-70 hover:opacity-100 hover:bg-[var(--pio-line)]",
        ].join(" ")}
      >
        {tab.label}
        {tab.count != null && (
          <span className={["ml-1.5 text-pio-2xs font-semibold", isActive ? "opacity-70" : "opacity-50"].join(" ")}>
            {tab.count.toLocaleString()}
          </span>
        )}
      </button>
    );
  }

  return (
    <section ref={panelRef} className="min-w-0 flex flex-col h-full">
      <div
        className="shrink-0 bg-[var(--pio-white)] px-3 sm:px-5 pb-4 pt-4 shadow-[0_1px_0_rgba(17,22,16,0.07)]"
        role="tablist"
        aria-label="Analysis results"
      >
        {/* relative wrapper lets the fade gradient sit over the right edge */}
        <div className="relative">
          <div
            ref={tabStripRef}
            className="flex gap-1 overflow-x-auto scrollbar-hide"
            onScroll={() => onTabStripScroll?.(tabStripRef.current?.scrollLeft ?? 0)}
          >
            {visibleTabs.map((tab) => <TabButton key={tab.id} tab={tab} />)}
          </div>
          {/* right-edge fade — signals hidden tabs without a scrollbar */}
          {visibleTabs.length > 4 && (
            <div className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l from-[var(--pio-white)] to-transparent" />
          )}
        </div>
      </div>

      <div ref={contentRef} className="flex-1 min-h-0 overflow-y-auto scrollbar-thin-panel">
      <AnimatePresence mode="wait" initial={false}>
      <motion.div
        key={selectedTab}
        initial={{ opacity: 0, y: 5 }}
        animate={{ opacity: 1, y: 0 }}
        exit={{ opacity: 0, y: -5 }}
        transition={{ duration: 0.14, ease: "easeOut" }}
        className="min-w-0 px-5 pb-6 pt-6"
      >
        {selectedTab === "overview" ? (
          <div className="grid min-w-0 max-w-full gap-6 overflow-hidden">
            <>
              {(() => {
                const src = analysis.metadata?.source;
                const isBoltz = src === "boltz";
                const isChai = src === "chai";
                const isPredictedUpload = isBoltz || isChai;
                const isAlphaFold = src === "alphafold";
                const sourceLabel = isBoltz ? "Boltz-1" : isChai ? "Chai-1" : null;

                return (
                  <>
                    {/* Boltz / Chai source badge */}
                    {isPredictedUpload && (
                      <div className="flex items-center gap-2">
                        <span className="pio-badge pio-badge-predicted">{sourceLabel}</span>
                        <span className="text-pio-xs text-[var(--pio-graphite)]">Predicted structure</span>
                      </div>
                    )}

                    {/* Title + link (RCSB / AlphaFold DB entries) */}
                    {analysis.metadata && !isPredictedUpload && src !== "upload" && (() => {
                      const rawTitle = analysis.metadata.title ?? analysis.metadata.pdb_id ?? analysis.metadata.uniprot_id ?? "Structure";
                      const title = toTitleCase(rawTitle.replace(/\s+at\s+[\d.]+\s+angstroms?\s+resolution\s*$/i, "").trim());
                      const entryUrl = isAlphaFold ? analysis.metadata.alphafold_url : analysis.metadata.rcsb_url;
                      return (
                        <div className="flex items-start gap-3">
                          <h2 className="pio-section-title">{title}</h2>
                          {entryUrl && (
                            <a href={entryUrl} target="_blank" rel="noreferrer" aria-label={isAlphaFold ? "AlphaFold DB entry" : "RCSB entry"}
                              style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 32, height: 32, borderRadius: "50%", background: "var(--pio-highlight)", color: "var(--pio-highlight-text)", flexShrink: 0, textDecoration: "none" }}>
                              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true">
                                <path d="M2.5 11.5L11.5 2.5M11.5 2.5H6M11.5 2.5V8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
                              </svg>
                            </a>
                          )}
                        </div>
                      );
                    })()}
                  </>
                );
              })()}
              {analysis.uniprot_annotations && (
                <UniProtPanel annotations={analysis.uniprot_annotations} />
              )}
              <MetadataPanel metadata={analysis.metadata ?? null} />
              <SummaryCards analysis={analysis} />
              {/* Global model scores (Boltz / Chai ptm / iptm / pde) */}
              {analysis.global_scores && (
                <GlobalScoresOverview scores={analysis.global_scores} />
              )}
              <InteractionSummaryPanel summary={analysis.interaction_summary ?? null} />
            </>
          </div>
        ) : null}

        {selectedTab === "chains" ? (
          <ChainTable
            chains={chains}
            selection={selection}
            onSelect={onChainSelect}
          />
        ) : null}

        {selectedTab === "ligands" ? (
          <div className="min-w-0" style={{ display: "flex", flexDirection: "column", gap: 24 }}>
            <LigandTable ligands={ligands} selection={selection} onSelect={onLigandSelect} />
            <LigandInteractionPanel ligandInteractions={analysis?.ligand_interactions ?? []} onExport={onExportLigands} />
          </div>
        ) : null}

        {selectedTab === "contacts" ? (
          <div className="min-w-0">
            {/* Heading row */}
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
              <h2 className="text-pio-4xl" style={{ fontWeight: 700, letterSpacing: "-0.015em", color: "var(--pio-ink)", flex: 1, minWidth: 0 }}>Contacts</h2>
              <button
                type="button"
                onClick={onExportContacts}
                disabled={!allContactCount}
                style={{ background: "var(--pio-sky)", border: "none", borderRadius: "50%", width: 30, height: 30, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, marginLeft: 12, color: "var(--pio-highlight)", opacity: !allContactCount ? 0.45 : 1 }}
                title="Export CSV"
              >
                <Download size={14} />
              </button>
            </div>
            <p className="text-pio-md" style={{ color: "var(--pio-graphite)", lineHeight: 1.5, marginTop: 4 }}>
              Closest atom pair per categorized contact.{hasContactConfidence && <span className="text-pio-xs" style={{ opacity: 0.55 }}> Trust labels are pLDDT-based review heuristics, not validated metrics.</span>}
            </p>
            <ContactCategoryFilter
              value={contactFilter}
              onChange={onContactFilterChange}
              showLowConfidence={hasContactConfidence}
            />
            {hasContactConfidence ? (
              <ContactConfidenceSummary
                lowConfidenceContactCount={lowConfidenceContactCount}
                totalContactCount={allContactCount}
              />
            ) : null}
            <ContactTable
              contacts={contacts}
              totalCount={totalContactCount}
              selection={selection}
              onSelect={onContactSelect}
            />
          </div>
        ) : null}

        {selectedTab === "confidence" ? (
          <ConfidencePanel
            confidence={analysis?.confidence ?? null}
            residueConfidences={residueConfidences}
            colorMode={viewerColorMode}
            onColorModeChange={onViewerColorModeChange}
          />
        ) : null}

        {selectedTab === "pae" ? <PaePanel pae={analysis?.pae ?? null} /> : null}

        {selectedTab === "quality" ? <QualityPanel analysis={analysis} /> : null}

        {selectedTab === "methods" ? <ProvenancePanel provenance={provenance} /> : null}

        {selectedTab === "interfaces" && (analysis?.interface_analysis?.chain_pairs?.length ?? 0) > 0 ? (
          <InterfacesTab
            interfaceAnalysis={analysis.interface_analysis!}
            pae={analysis.pae ?? null}
            confidence={analysis.confidence ?? null}
            contacts={analysis.contacts}
          />
        ) : null}
      </motion.div>
      </AnimatePresence>
      </div>
      <div className="shrink-0 h-5" />
    </section>
  );
}

function UniProtPanel({ annotations }: { annotations: UniProtAnnotations }) {
  const hasContent =
    annotations.function ||
    annotations.domains.length > 0 ||
    annotations.active_sites.length > 0 ||
    annotations.binding_sites.length > 0 ||
    (annotations.variants?.length ?? 0) > 0;
  if (!hasContent) return null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {annotations.function && (
        <div style={{ background: "var(--pio-paper)", borderRadius: 10, padding: "12px 14px" }}>
          <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.07em", textTransform: "uppercase", color: "var(--pio-graphite)" }}>
            Function
          </p>
          <p className="text-pio-base" style={{ lineHeight: 1.6, marginTop: 6, color: "var(--pio-ink)" }}>
            {annotations.function}
          </p>
        </div>
      )}
      {(annotations.domains.length > 0 || annotations.active_sites.length > 0 || annotations.binding_sites.length > 0) && (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(140px, 1fr))", gap: 10 }}>
          {annotations.domains.length > 0 && (
            <UniProtFeatureSection
              label="Domains"
              items={annotations.domains}
            />
          )}
          {annotations.active_sites.length > 0 && (
            <UniProtFeatureSection
              label="Active sites"
              items={annotations.active_sites}
            />
          )}
          {annotations.binding_sites.length > 0 && (
            <UniProtFeatureSection
              label="Binding sites"
              items={annotations.binding_sites}
            />
          )}
        </div>
      )}
      {(annotations.variants?.length ?? 0) > 0 && (
        <UniProtFeatureSection
          label="Natural variants"
          items={(annotations.variants ?? []).slice(0, 25)}
          overflow={Math.max(0, (annotations.variants?.length ?? 0) - 25)}
        />
      )}
    </div>
  );
}

function UniProtFeatureSection({
  label,
  items,
  overflow = 0,
}: {
  label: string;
  items: Array<{ description: string | null; start: number | null; end: number | null }>;
  overflow?: number;
}) {
  const totalCount = items.length + overflow;
  return (
    <div style={{ background: "var(--pio-paper)", borderRadius: 10, padding: "12px 14px" }}>
      <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.07em", textTransform: "uppercase", color: "var(--pio-graphite)" }}>
        {label} <span style={{ fontFamily: "var(--font-pio-mono)", opacity: 0.6 }}>{totalCount}</span>
      </p>
      <ul style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6 }}>
        {items.map((item, i) => {
          const pos = item.start != null
            ? item.start === item.end
              ? `pos. ${item.start}`
              : `${item.start}–${item.end}`
            : null;
          return (
            <li key={i} className="text-pio-sm" style={{ color: "var(--pio-ink)", lineHeight: 1.45 }}>
              {item.description && (
                <span style={{ fontWeight: 600 }}>{item.description}</span>
              )}
              {pos && (
                <span className="text-pio-xs" style={{ fontFamily: "var(--font-pio-mono)", color: "var(--pio-graphite)", marginLeft: item.description ? 6 : 0 }}>
                  {pos}
                </span>
              )}
            </li>
          );
        })}
        {overflow > 0 && (
          <li className="text-pio-xs" style={{ color: "var(--pio-graphite)", fontStyle: "italic", marginTop: 2 }}>
            +{overflow.toLocaleString()} more — see UniProt for full list
          </li>
        )}
      </ul>
    </div>
  );
}

function PldDTCell({ value }: { value: number | null }) {
  if (value == null) return <span className="text-pio-sm" style={{ color: "var(--pio-graphite)", opacity: 0.5 }}>—</span>;
  const color = value >= 90 ? "var(--pio-green-deep)" : value >= 70 ? "var(--pio-ink)" : "var(--pio-coral)";
  return <span className="text-pio-sm" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 600, color }}>{value.toFixed(1)}</span>;
}

function InterfaceResidueList({ residues, label }: { residues: InterfaceResidue[]; label: string }) {
  const [expanded, setExpanded] = useState(false);
  const MAX_SHOWN = 8;
  const shown = expanded ? residues : residues.slice(0, MAX_SHOWN);
  return (
    <div style={{ flex: 1, minWidth: 0 }}>
      <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase", color: "var(--pio-graphite)", marginBottom: 6 }}>
        Chain {label} <span style={{ opacity: 0.6, fontWeight: 400 }}>({residues.length})</span>
      </p>
      <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
        {shown.map((r) => {
          const plddtColor = r.plddt == null ? "var(--pio-graphite)" : r.plddt >= 90 ? "var(--pio-green-deep)" : r.plddt >= 70 ? "var(--pio-ink)" : "var(--pio-coral)";
          return (
            <div key={`${r.chain_id}-${r.residue_number}`}
                 style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "3px 7px", borderRadius: 5, background: "var(--pio-white)" }}>
              <div style={{ display: "flex", alignItems: "baseline", gap: 4 }}>
                <span className="text-pio-3xs" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 700, color: "var(--pio-ink)" }}>{r.residue_name}</span>
                <span className="text-pio-3xs" style={{ fontFamily: "var(--font-pio-mono)", color: "var(--pio-graphite)" }}>{r.residue_number}</span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
                <span className="text-pio-3xs" style={{ color: "var(--pio-graphite)" }}>{r.contact_count}c</span>
                {r.plddt != null && (
                  <span className="text-pio-3xs" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 600, color: plddtColor }}>{r.plddt.toFixed(0)}</span>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {residues.length > MAX_SHOWN && (
        <button
          onClick={() => setExpanded(!expanded)}
          style={{ marginTop: 5, color: "var(--pio-highlight)", background: "none", border: "none", cursor: "pointer", padding: 0, fontWeight: 600 }}
        >
          {expanded ? "Show less" : `+${residues.length - MAX_SHOWN} more`}
        </button>
      )}
    </div>
  );
}

function pldDTCategory(v: number): "very_high" | "confident" | "low" | "very_low" {
  if (v >= 90) return "very_high";
  if (v >= 70) return "confident";
  if (v >= 50) return "low";
  return "very_low";
}

const PLDDT_BADGE: Record<string, { cls: string; label: string }> = {
  very_high: { cls: "pio-badge-active",    label: "Very high (≥90)" },
  confident:  { cls: "pio-badge-predicted", label: "Confident (≥70)" },
  low:        { cls: "pio-badge-caution",   label: "Low (≥50)" },
  very_low:   { cls: "pio-badge-warning",   label: "Very low (<50)" },
};

function InterfaceConfidenceSummary({
  pair,
  pae,
}: {
  pair: ChainPairSummary;
  pae: PaeSummary | null;
}) {
  const hasPlddt = pair.mean_plddt_a != null || pair.mean_plddt_b != null;
  if (!hasPlddt && !pae) return null;

  const catA = pair.mean_plddt_a != null ? pldDTCategory(pair.mean_plddt_a) : null;
  const catB = pair.mean_plddt_b != null ? pldDTCategory(pair.mean_plddt_b) : null;

  const overallLabel = (() => {
    if (!catA && !catB) return null;
    const cats = [catA, catB].filter(Boolean) as string[];
    const worst = ["very_low", "low", "confident", "very_high"].find((c) => cats.includes(c))!;
    if (worst === "very_high") return { text: "High-confidence interface", cls: "pio-badge-active" };
    if (worst === "confident")  return { text: "Confident interface",       cls: "pio-badge-predicted" };
    if (worst === "low")        return { text: "Low-confidence interface",  cls: "pio-badge-caution" };
    return { text: "Very low confidence — interpret carefully", cls: "pio-badge-warning" };
  })();

  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12, flexWrap: "wrap" }}>
      {hasPlddt && (
        <>
          {([["Chain " + pair.chain_a, pair.mean_plddt_a, catA], ["Chain " + pair.chain_b, pair.mean_plddt_b, catB]] as const).map(([label, val, cat]) => (
            <div key={String(label)} style={{ display: "flex", alignItems: "center", gap: 6, background: "var(--pio-white)", borderRadius: 7, padding: "4px 10px" }}>
              <span className="text-pio-3xs" style={{ fontWeight: 600, color: "var(--pio-graphite)", textTransform: "uppercase", letterSpacing: "0.06em" }}>{label}</span>
              {val != null && cat ? (
                <>
                  <span className="text-pio-base" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 700, color: "var(--pio-ink)" }}>{val.toFixed(1)}</span>
                  <span className={`pio-badge ${PLDDT_BADGE[cat].cls}`} style={{ padding: "1px 6px" }}>{PLDDT_BADGE[cat].label}</span>
                </>
              ) : (
                <span className="text-pio-3xs" style={{ color: "var(--pio-graphite)", opacity: 0.5 }}>—</span>
              )}
            </div>
          ))}
        </>
      )}
      {overallLabel && (
        <span className={`pio-badge ${overallLabel.cls}`} style={{ padding: "3px 9px" }}>{overallLabel.text}</span>
      )}
    </div>
  );
}

const CONTACT_MAP_CELL_CLR: Record<string, string> = {
  "h-bond":       "var(--pio-lavender)",
  "salt-bridge":  "var(--pio-amber)",
  "aromatic":     "var(--pio-lavender-pale)",
  "pi-cation":    "var(--pio-sky)",
  "hydrophobic":  "var(--pio-green)",
  "halogen-bond": "var(--pio-coral)",
  "unclassified": "var(--pio-graphite)",
};
const CONTACT_MAP_LEGEND = [
  { key: "h-bond",       label: "H-bond" },
  { key: "salt-bridge",  label: "Salt bridge" },
  { key: "hydrophobic",  label: "Hydrophobic" },
  { key: "aromatic",     label: "Aromatic" },
  { key: "pi-cation",    label: "π-cation" },
  { key: "halogen-bond", label: "Halogen" },
];
const CLASS_PRIORITY = ["salt-bridge", "h-bond", "pi-cation", "halogen-bond", "aromatic", "hydrophobic", "unclassified"];
const AA1: Record<string, string> = {
  ALA:"A",ARG:"R",ASN:"N",ASP:"D",CYS:"C",GLN:"Q",GLU:"E",GLY:"G",
  HIS:"H",ILE:"I",LEU:"L",LYS:"K",MET:"M",PHE:"F",PRO:"P",
  SER:"S",THR:"T",TRP:"W",TYR:"Y",VAL:"V",
};

function InterfaceContactMap({
  pair,
  contacts,
}: {
  pair: ChainPairSummary;
  contacts: ContactRecord[];
}) {
  const MAX_MAP = 15;
  const LABEL_W = 44;
  const HEADER_H = 38;

  // Top N by contact count
  const residuesA = pair.interface_residues_a
    .slice().sort((a, b) => b.contact_count - a.contact_count).slice(0, MAX_MAP);
  const residuesB = pair.interface_residues_b
    .slice().sort((a, b) => b.contact_count - a.contact_count).slice(0, MAX_MAP);

  // Measure container to compute square cell size
  const containerRef = useRef<HTMLDivElement>(null);
  const [cellSize, setCellSize] = useState(14);
  useEffect(() => {
    const el = containerRef.current;
    if (!el || residuesB.length === 0) return;
    const compute = () => {
      const available = el.clientWidth - LABEL_W;
      if (available > 0) setCellSize(Math.max(8, Math.min(Math.floor(available / residuesB.length), 24)));
    };
    compute();
    const ro = new ResizeObserver(compute);
    ro.observe(el);
    return () => ro.disconnect();
  }, [residuesB.length]);

  if (residuesA.length === 0 || residuesB.length === 0) return null;

  const shortLabel = (r: InterfaceResidue) => `${AA1[r.residue_name] ?? r.residue_name[0]}${r.residue_number}`;

  // Build map: "resNumA_resNumB" → best interaction_class
  const contactMap = new Map<string, string>();
  for (const c of contacts) {
    let rA: string | null = null, rB: string | null = null;
    if (c.chain_a === pair.chain_a && c.chain_b === pair.chain_b) { rA = c.residue_a; rB = c.residue_b; }
    else if (c.chain_a === pair.chain_b && c.chain_b === pair.chain_a) { rA = c.residue_b; rB = c.residue_a; }
    if (rA && rB) {
      const key = `${rA}_${rB}`;
      const cls = c.interaction_class ?? "unclassified";
      const ex = contactMap.get(key);
      if (!ex || CLASS_PRIORITY.indexOf(cls) < CLASS_PRIORITY.indexOf(ex)) contactMap.set(key, cls);
    }
  }

  if (contactMap.size === 0) return null;

  const classesPresent = new Set(contactMap.values());
  const truncated = pair.interface_residues_a.length > MAX_MAP || pair.interface_residues_b.length > MAX_MAP;

  return (
    <div ref={containerRef} style={{ marginBottom: 14 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
        <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.08em", color: "var(--pio-graphite)", textTransform: "uppercase" }}>
          Contact map
        </p>
        {truncated && (
          <span className="text-pio-3xs" style={{ color: "var(--pio-graphite)", opacity: 0.7 }}>top {MAX_MAP} per chain</span>
        )}
      </div>

      {/* CSS grid — square cells sized to fill the container width */}
      <div style={{
        display: "grid",
        gridTemplateColumns: `${LABEL_W}px repeat(${residuesB.length}, ${cellSize}px)`,
        gridTemplateRows: `${HEADER_H}px repeat(${residuesA.length}, ${cellSize}px)`,
      }}>
        {/* Corner */}
        <div />
        {/* Column headers — chain B (rotated) */}
        {residuesB.map((res) => (
          <div key={res.residue_number} style={{ display: "flex", alignItems: "flex-end", justifyContent: "center", overflow: "hidden", paddingBottom: 6 }}>
            <span className="text-pio-3xs" style={{ color: "var(--pio-graphite)", writingMode: "vertical-lr", transform: "rotate(180deg)", whiteSpace: "nowrap" }}>
              {shortLabel(res)}
            </span>
          </div>
        ))}
        {/* Data rows — chain A */}
        {residuesA.map((resA) => (
          <React.Fragment key={resA.residue_number}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", paddingRight: 8, overflow: "hidden" }}>
              <span className="text-pio-3xs" style={{ color: "var(--pio-graphite)", whiteSpace: "nowrap" }}>{shortLabel(resA)}</span>
            </div>
            {residuesB.map((resB) => {
              const cls = contactMap.get(`${resA.residue_number}_${resB.residue_number}`);
              return (
                <div
                  key={resB.residue_number}
                  title={cls ? `${resA.residue_name}${resA.residue_number}–${resB.residue_name}${resB.residue_number} (${cls})` : undefined}
                  style={{
                    background: cls ? CONTACT_MAP_CELL_CLR[cls] ?? CONTACT_MAP_CELL_CLR.unclassified : "transparent",
                    border: "1px solid var(--pio-line)",
                    boxSizing: "border-box",
                    opacity: cls ? 1 : 0.15,
                  }}
                />
              );
            })}
          </React.Fragment>
        ))}
      </div>

      {/* Axis info + legend (wraps to 2 rows) */}
      <div style={{ display: "flex", gap: 8, marginTop: 6, flexWrap: "wrap", alignItems: "center" }}>
        <span className="text-pio-3xs" style={{ color: "var(--pio-graphite)", opacity: 0.7, marginRight: 4 }}>
          Rows: Chain {pair.chain_a} · Cols: Chain {pair.chain_b}
        </span>
        {CONTACT_MAP_LEGEND.filter((l) => classesPresent.has(l.key)).map((l) => (
          <div key={l.key} style={{ display: "flex", alignItems: "center", gap: 3 }}>
            <span style={{ width: 8, height: 8, borderRadius: 2, background: CONTACT_MAP_CELL_CLR[l.key], flexShrink: 0, display: "inline-block" }} />
            <span className="text-pio-3xs" style={{ color: "var(--pio-graphite)" }}>{l.label}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function InterfacesTab({
  interfaceAnalysis,
  pae,
  confidence,
  contacts,
}: {
  interfaceAnalysis: InterfaceAnalysis;
  pae: PaeSummary | null;
  confidence: ConfidenceSummary | null;
  contacts: ContactRecord[];
}) {
  const [expandedPair, setExpandedPair] = useState<string | null>(null);

  return (
    <div className="min-w-0">
      <h2 className="text-pio-4xl" style={{ fontWeight: 700, letterSpacing: "-0.015em", color: "var(--pio-ink)" }}>Interfaces</h2>
      <p className="text-pio-md" style={{ color: "var(--pio-graphite)", lineHeight: 1.5, marginTop: 4 }}>
        Inter-chain contact summary — click a row to see interface residues
      </p>

      {/* Summary tiles */}
      <div style={{ display: "grid", gridTemplateColumns: confidence ? "1fr 1fr 1fr 1fr" : "1fr 1fr 1fr", gap: 10, marginTop: 16 }}>
        <div style={{ background: "var(--pio-paper)", borderRadius: 10, padding: "12px 14px" }}>
          <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.08em", color: "var(--pio-graphite)", textTransform: "uppercase" }}>Inter-chain contacts</p>
          <p className="text-pio-4xl" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 700, marginTop: 4, color: "var(--pio-ink)" }}>
            {interfaceAnalysis.inter_chain_contact_count.toLocaleString()}
          </p>
        </div>
        <div style={{ background: "var(--pio-paper)", borderRadius: 10, padding: "12px 14px" }}>
          <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.08em", color: "var(--pio-graphite)", textTransform: "uppercase" }}>Chain pairs</p>
          <p className="text-pio-4xl" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 700, marginTop: 4, color: "var(--pio-ink)" }}>
            {interfaceAnalysis.chain_pairs.length}
          </p>
        </div>
        <div style={{ background: "var(--pio-paper)", borderRadius: 10, padding: "12px 14px" }}>
          <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.08em", color: "var(--pio-graphite)", textTransform: "uppercase" }}>Intra-chain contacts</p>
          <p className="text-pio-4xl" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 700, marginTop: 4, color: "var(--pio-ink)" }}>
            {interfaceAnalysis.intra_chain_contact_count.toLocaleString()}
          </p>
        </div>
        {confidence && (
          <div style={{ background: "var(--pio-paper)", borderRadius: 10, padding: "12px 14px" }}>
            <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.08em", color: "var(--pio-graphite)", textTransform: "uppercase" }}>Mean pLDDT</p>
            <p className="text-pio-4xl" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 700, marginTop: 4, color: "var(--pio-ink)" }}>
              {confidence.average_plddt.toFixed(1)}
            </p>
            {(() => {
              const cat = pldDTCategory(confidence.average_plddt);
              const b = PLDDT_BADGE[cat];
              return <span className={`pio-badge ${b.cls}`} style={{ padding: "2px 7px", marginTop: 5, display: "inline-block" }}>{b.label}</span>;
            })()}
          </div>
        )}
      </div>

      {/* Chain pairs table */}
      <div style={{ overflowX: "auto", marginTop: 20 }}>
        <div style={{ minWidth: 600 }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr 1fr 1fr 1fr 24px", columnGap: 8, borderBottom: "1px solid var(--pio-line)", padding: "8px 12px" }}>
            {["CHAIN A", "CHAIN B", "CONTACTS", "RES A", "RES B", "MEAN pLDDT A", "MEAN pLDDT B", ""].map((col, i) => (
              <p key={i} className="text-pio-3xs" style={{ fontWeight: 600, letterSpacing: "0.07em", color: "var(--pio-graphite)" }}>{col}</p>
            ))}
          </div>
          {interfaceAnalysis.chain_pairs.map((pair: ChainPairSummary, i: number) => {
            const pairKey = `${pair.chain_a}-${pair.chain_b}`;
            const isExpanded = expandedPair === pairKey;
            return (
              <div key={pairKey}>
                <div
                  style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr 1fr 1fr 1fr 24px", columnGap: 8, padding: "10px 12px", alignItems: "center", cursor: "pointer" }}
                  className="hover:bg-[var(--pio-paper)]"
                  onClick={() => setExpandedPair(isExpanded ? null : pairKey)}
                >
                  <span className="text-pio-base" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 600, color: "var(--pio-ink)" }}>{pair.chain_a}</span>
                  <span className="text-pio-base" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 600, color: "var(--pio-ink)" }}>{pair.chain_b}</span>
                  <span className="text-pio-sm" style={{ fontFamily: "var(--font-pio-mono)", color: "var(--pio-ink)" }}>{pair.contact_count.toLocaleString()}</span>
                  <span className="text-pio-sm" style={{ color: "var(--pio-graphite)" }}>{pair.interface_residue_count_a}</span>
                  <span className="text-pio-sm" style={{ color: "var(--pio-graphite)" }}>{pair.interface_residue_count_b}</span>
                  <PldDTCell value={pair.mean_plddt_a} />
                  <PldDTCell value={pair.mean_plddt_b} />
                  <span className="text-pio-sm" style={{ color: "var(--pio-graphite)", textAlign: "center", userSelect: "none" }}>{isExpanded ? "▲" : "▼"}</span>
                </div>
                {isExpanded && (
                  <div style={{ padding: "12px 12px 16px", background: "var(--pio-paper)", borderTop: "1px solid var(--pio-line)" }}>
                    <InterfaceConfidenceSummary pair={pair} pae={pae} />
                    <div style={{ display: "flex", gap: 12, alignItems: "flex-start" }}>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <InterfaceContactMap pair={pair} contacts={contacts} />
                      </div>
                      <div style={{ width: 1, background: "var(--pio-line)", flexShrink: 0, alignSelf: "stretch" }} />
                      <div style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 12 }}>
                        <InterfaceResidueList residues={pair.interface_residues_a} label={pair.chain_a} />
                        <InterfaceResidueList residues={pair.interface_residues_b} label={pair.chain_b} />
                      </div>
                    </div>
                  </div>
                )}
                {i < interfaceAnalysis.chain_pairs.length - 1 && (
                  <div style={{ height: 1, background: "var(--pio-line)" }} />
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

const REPORT_DIVIDER: React.CSSProperties = { paddingTop: 24, marginTop: 8 };

// ---------------------------------------------------------------------------
// Compare-cache reader — used by Report to surface the last comparison result
// ---------------------------------------------------------------------------
const REPORT_H2: React.CSSProperties = { fontWeight: 700, letterSpacing: "-0.015em", color: "var(--pio-ink)" };
const REPORT_SUB: React.CSSProperties = { color: "var(--pio-graphite)", lineHeight: 1.5, marginTop: 4 };
const REPORT_TILE: React.CSSProperties = { background: "var(--pio-paper)", borderRadius: 10, padding: "12px 14px" };
const REPORT_LABEL: React.CSSProperties = { fontWeight: 700, letterSpacing: "0.08em", color: "var(--pio-graphite)", textTransform: "uppercase" as const };
const REPORT_MONO: React.CSSProperties = { fontFamily: "var(--font-pio-mono)" };

function ReportLimitations({ hasConfidence, hasComparison }: { hasConfidence: boolean; hasComparison: boolean }) {
  const items = [
    "Contacts are the closest atom-pair distance between two residues — not centroid-to-centroid or any smoothed measure.",
    `Distance cutoff applies uniformly; contacts just above the cutoff are not shown even if functionally relevant.`,
    hasConfidence
      ? "pLDDT scores reflect AlphaFold prediction confidence, not experimental accuracy. Trust labels are heuristic review flags, not validated quality metrics."
      : null,
    "Water molecules and small ions are included in protein-water and ligand-water contact counts but excluded from residue-residue totals.",
    "No sequence alignment or structural superposition is performed. Chain IDs and residue numbers are taken directly from the coordinate file.",
    hasComparison
      ? "Structure comparison uses residue-level contact identity without structural alignment. Results may differ from RMSD or TM-score based comparisons."
      : null,
  ].filter(Boolean) as string[];

  return (
    <div>
      <h2 style={REPORT_H2}>Limitations</h2>
      <p style={REPORT_SUB}>Key assumptions and caveats to consider when interpreting these results.</p>
      <ul style={{ marginTop: 12, display: "flex", flexDirection: "column", gap: 8 }}>
        {items.map((item, i) => (
          <li key={i} className="text-pio-base" style={{ display: "flex", gap: 10, lineHeight: 1.6, color: "var(--pio-graphite)" }}>
            <span style={{ flexShrink: 0, marginTop: 2, width: 14, height: 14, borderRadius: "50%", background: "var(--pio-line-strong)", display: "inline-block" }} />
            {item}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ReportComparisonSection({ snapshot }: { snapshot: CompareSessionEntry }) {
  const { comparison, cutoff, labelA, labelB } = snapshot;
  const { shared_contact_count, gained_contact_count, lost_contact_count } = comparison.contacts;
  const tiles: [string, number, string][] = [
    ["Shared contacts", shared_contact_count, "var(--pio-ink)"],
    ["Gained in B", gained_contact_count, "var(--pio-green-deep)"],
    ["Lost from A", lost_contact_count, "var(--pio-coral-deep)"],
  ];
  return (
    <div>
      <h2 style={REPORT_H2}>Structure Comparison</h2>
      <p style={REPORT_SUB}>
        Comparing <strong>{labelA}</strong> vs <strong>{labelB}</strong> at {cutoff.toFixed(1)} Å cutoff.
      </p>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8, marginTop: 14 }}>
        {tiles.map(([label, value, color]) => (
          <div key={label} style={REPORT_TILE}>
            <p style={REPORT_LABEL}>{label}</p>
            <p className="text-pio-4xl" style={{ ...REPORT_MONO, fontWeight: 700, color, lineHeight: 1, marginTop: 4 }}>
              {value.toLocaleString()}
            </p>
          </div>
        ))}
      </div>
      {comparison.warnings.map((w, i) => (
        <p key={i} className="text-pio-sm" style={{ marginTop: 8, color: "var(--pio-amber-deep)" }}>{w}</p>
      ))}
    </div>
  );
}

function ReportWorkspace({
  analysis,
  provenance,
  contacts,
  savedRuns,
  onExportContacts,
  onExportLigands,
  onExportAnalysisJson,
  onLoadSample,
  onFocusRcsb,
  onFocusAlphaFold,
  onLoadRun,
}: {
  analysis: AnalysisResponse | null;
  provenance: ProvenanceRecord | null;
  contacts: ContactRecord[];
  savedRuns: SavedRunMeta[];
  onExportContacts: () => void;
  onExportLigands: () => void;
  onExportAnalysisJson: () => void;
  onLoadSample: () => void;
  onFocusRcsb: () => void;
  onFocusAlphaFold: () => void;
  onLoadRun: (id: string) => void;
}) {
  const comparisonSnapshot = getCompareSession();

  // Show compare results when they're more recent than the explore analysis
  const compareIsNewer =
    comparisonSnapshot != null &&
    analysis != null &&
    provenance?.analysisTimestamp != null &&
    new Date(comparisonSnapshot.savedAt).getTime() > new Date(provenance.analysisTimestamp).getTime();

  const showCompare = comparisonSnapshot != null && (analysis == null || compareIsNewer);

  if (!analysis || compareIsNewer) {
    if (showCompare && comparisonSnapshot) {
      return (
        <div className="h-full flex flex-col">
          <div className="mx-auto w-full max-w-[960px] flex-1 min-h-0 flex flex-col rounded-[16px] border border-[var(--pio-line)] bg-[var(--pio-white)] shadow-[0_2px_4px_rgba(17,22,16,0.06),0_12px_32px_rgba(17,22,16,0.10),0_1px_0px_rgba(17,22,16,0.04)] overflow-clip pr-[3px] pt-[20px] pb-[20px]">
            <div className="overflow-y-auto flex-1 scrollbar-thin-report" style={{ padding: "12px 33px 36px 36px" }}>
              <ReportComparisonSection snapshot={comparisonSnapshot} />
              {savedRuns.length > 0 && (
                <div style={REPORT_DIVIDER}>
                  <RunHistoryTimeline savedRuns={savedRuns} onLoadRun={onLoadRun} />
                </div>
              )}
              <div style={REPORT_DIVIDER}>
                <ReportLimitations hasConfidence={false} hasComparison={true} />
              </div>
            </div>
          </div>
        </div>
      );
    }
    if (savedRuns.length > 0) {
      return (
        <div className="h-full flex flex-col">
          <div className="mx-auto w-full max-w-[960px] flex-1 min-h-0 flex flex-col rounded-[16px] border border-[var(--pio-line)] bg-[var(--pio-white)] shadow-[0_2px_4px_rgba(17,22,16,0.06),0_12px_32px_rgba(17,22,16,0.10),0_1px_0px_rgba(17,22,16,0.04)] overflow-clip pr-[3px] pt-[20px] pb-[20px]">
            <div className="overflow-y-auto flex-1 scrollbar-thin-report" style={{ padding: "12px 33px 36px 36px" }}>
              <RunHistoryTimeline savedRuns={savedRuns} onLoadRun={onLoadRun} />
              <div style={REPORT_DIVIDER}>
                <ReportLimitations hasConfidence={false} hasComparison={false} />
              </div>
            </div>
          </div>
        </div>
      );
    }
    return (
      <div className="flex min-h-full items-center justify-center p-8">
        <div className="w-full max-w-[480px] rounded-[16px] border border-[var(--pio-line)] bg-[var(--pio-white)] p-10 text-center shadow-[0_2px_4px_rgba(17,22,16,0.06),0_12px_32px_rgba(17,22,16,0.10),0_1px_0px_rgba(17,22,16,0.04)]">
          <div style={{ width: 52, height: 52, borderRadius: "50%", background: "rgba(199,217,236,0.4)", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 16px" }}>
            <Database size={22} color="var(--pio-highlight)" />
          </div>
          <h2 className="text-pio-2xl" style={{ fontWeight: 700, color: "var(--pio-ink)" }}>No analysis yet</h2>
          <p className="text-pio-md" style={{ color: "var(--pio-graphite)", lineHeight: 1.6, marginTop: 8 }}>
            Load and analyze a structure first, then return here for a concise summary with methods and provenance.
          </p>
          <div style={{ display: "flex", gap: 8, marginTop: 20, justifyContent: "center", flexWrap: "wrap" }}>
            {([["Load sample", onLoadSample], ["Fetch PDB ID", onFocusRcsb], ["Fetch UniProt", onFocusAlphaFold]] as const).map(([label, fn]) => (
              <button key={label} type="button" onClick={fn}
                className="rounded-[12px] border border-[var(--pio-line-strong)] bg-[var(--pio-white)] px-4 py-2 text-pio-base font-semibold text-[var(--pio-ink)] hover:bg-[var(--pio-sand)]">
                {label}
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col">
    <div className="mx-auto w-full max-w-[960px] flex-1 min-h-0 flex flex-col rounded-[16px] border border-[var(--pio-line)] bg-[var(--pio-white)] shadow-[0_2px_4px_rgba(17,22,16,0.06),0_12px_32px_rgba(17,22,16,0.10),0_1px_0px_rgba(17,22,16,0.04)] overflow-clip pr-[3px] pt-[20px] pb-[20px]">
    <div className="overflow-y-auto flex-1 scrollbar-thin-report" style={{ padding: "12px 33px 36px 36px" }}>
      <ReportHeader analysis={analysis} provenance={provenance} onExportContacts={onExportContacts} onExportLigands={onExportLigands} onExportAnalysisJson={onExportAnalysisJson} />
      {analysis.uniprot_annotations && (
        <div style={REPORT_DIVIDER}>
          <UniProtPanel annotations={analysis.uniprot_annotations} />
        </div>
      )}
      <div style={REPORT_DIVIDER}>
        <MetadataPanel metadata={analysis.metadata ?? null} />
      </div>
      <div style={REPORT_DIVIDER}>
        <SummaryCards analysis={analysis} />
      </div>
      <div style={REPORT_DIVIDER}>
        <InteractionSummaryPanel summary={analysis.interaction_summary ?? null} />
      </div>
      <div style={REPORT_DIVIDER}>
        <ReportContactSummary contacts={contacts} />
      </div>
      {analysis.ligand_interactions.length > 0 && (
        <div style={REPORT_DIVIDER}>
          <LigandInteractionPanel ligandInteractions={analysis.ligand_interactions} onExport={onExportLigands} />
        </div>
      )}
      <ReportConfidenceSummary confidence={analysis.confidence} pae={analysis.pae} />
      <div style={REPORT_DIVIDER}>
        <QualityPanel analysis={analysis} />
      </div>
      <div style={REPORT_DIVIDER}>
        <ProvenancePanel provenance={provenance} showExport={false} />
      </div>
      {savedRuns.length > 0 && (
        <div style={REPORT_DIVIDER}>
          <RunHistoryTimeline savedRuns={savedRuns} onLoadRun={onLoadRun} />
        </div>
      )}
      <div style={REPORT_DIVIDER}>
        <ReportLimitations hasConfidence={analysis.confidence != null} hasComparison={false} />
      </div>
    </div>
    </div>
    </div>
  );
}

function ReportHeader({
  analysis,
  provenance,
  onExportContacts,
  onExportLigands,
  onExportAnalysisJson,
}: {
  analysis: AnalysisResponse;
  provenance: ProvenanceRecord | null;
  onExportContacts: () => void;
  onExportLigands: () => void;
  onExportAnalysisJson: () => void;
}) {
  const metadata = analysis.metadata;
  const isAlphaFold = metadata?.source === "alphafold";
  const rawTitle =
    metadata?.title ??
    metadata?.pdb_id ??
    metadata?.uniprot_id ??
    provenance?.fileName ??
    "Current structure analysis";
  const title = toTitleCase(rawTitle.replace(/\s+at\s+[\d.]+\s+angstroms?\s+resolution\s*$/i, "").trim());
  const entryUrl = isAlphaFold ? metadata?.alphafold_url : metadata?.rcsb_url;

  const facts: Array<[string, string]> = [
    ["Source", String(provenance?.inputSource ?? analysis.metadata?.source ?? "upload")],
    ["Source ID", String(provenance?.sourceId ?? "N/A")],
    ["Structure type", String(provenance?.structureKind ?? "uploaded coordinates")],
    ["Generated", provenance ? formatTimestamp(provenance.analysisTimestamp) : "N/A"],
  ];

  const exports: Array<[string, () => void, boolean]> = [
    ["Contacts CSV", onExportContacts, false],
    ["Ligands CSV", onExportLigands, !analysis.ligand_interactions.length],
    ["Analysis JSON", onExportAnalysisJson, false],
  ];

  return (
    <div>
      {/* Label */}
      <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.1em", color: "var(--pio-highlight)", textTransform: "uppercase", marginBottom: 10 }}>Report</p>

      {/* Title + external link */}
      <div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
        <h1 className="text-pio-5xl" style={{ fontWeight: 800, letterSpacing: "-0.02em", color: "var(--pio-ink)", lineHeight: 1.2, flex: 1, minWidth: 0 }}>{title}</h1>
        {entryUrl ? (
          <a href={entryUrl} target="_blank" rel="noreferrer" aria-label={isAlphaFold ? "AlphaFold DB entry" : "RCSB entry"}
            style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 30, height: 30, borderRadius: "50%", background: "var(--pio-highlight)", color: "var(--pio-highlight-text)", flexShrink: 0, textDecoration: "none", marginTop: 4 }}>
            <svg width="13" height="13" viewBox="0 0 14 14" fill="none" aria-hidden="true">
              <path d="M2.5 11.5L11.5 2.5M11.5 2.5H6M11.5 2.5V8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>
          </a>
        ) : null}
      </div>

      {/* Subtitle */}
      <p style={{ ...REPORT_SUB, maxWidth: 560, marginTop: 8 }}>
        Structure metadata, interaction metrics, ligand analysis, confidence signals, quality warnings, and provenance.
      </p>

      {/* Export buttons */}
      <div style={{ display: "flex", gap: 8, marginTop: 16, flexWrap: "wrap" }}>
        {exports.map(([label, fn, disabled]) => (
          <button key={label} type="button" onClick={fn} disabled={disabled}
            style={{ borderRadius: 12, border: "1px solid var(--pio-line-strong)", background: "var(--pio-white)", color: "var(--pio-ink)", padding: "7px 13px", fontWeight: 600, cursor: disabled ? "not-allowed" : "pointer", display: "flex", alignItems: "center", gap: 6, opacity: disabled ? 0.45 : 1 }}>
            <Download size={12} color={disabled ? "var(--pio-graphite)" : "var(--pio-highlight)"} />
            {label}
          </button>
        ))}
      </div>

      {/* Provenance fact tiles */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 8, marginTop: 20 }}>
        {facts.map(([label, value]) => (
          <div key={label} style={REPORT_TILE}>
            <p style={REPORT_LABEL}>{label}</p>
            <p className="text-pio-base" style={{ ...REPORT_MONO, fontWeight: 600, color: "var(--pio-ink)", marginTop: 4 }}>{value}</p>
          </div>
        ))}
      </div>
    </div>
  );
}

const REPORT_CONTACT_GRID = "1fr 1fr 1fr 1fr 1fr";

function ReportContactSummary({ contacts }: { contacts: ContactRecord[] }) {
  if (!contacts.length) return null;

  const lowConfidenceContacts = contacts.filter((c) => c.confidence_warning).length;
  const closestContacts = [...contacts].sort((a, b) => a.distance_angstrom - b.distance_angstrom).slice(0, 10);
  const hasConfidence = contacts.some((c) => c.source_residue_confidence || c.target_residue_confidence);
  const chipBase: React.CSSProperties = { borderRadius: 999, fontWeight: 500, display: "inline-block", padding: "3px 8px", whiteSpace: "nowrap" };

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
        <div>
          <h2 style={REPORT_H2}>Contact Report</h2>
          <p style={REPORT_SUB}>Closest 10 contacts by distance for the current cutoff.</p>
        </div>
        {hasConfidence && (
          <span className="text-pio-sm" style={{ background: "rgba(194,160,64,0.12)", border: "1px solid rgba(194,160,64,0.3)", borderRadius: 8, padding: "5px 12px", fontWeight: 600, color: "#5C4A00", flexShrink: 0 }}>
            {lowConfidenceContacts} low-confidence
          </span>
        )}
      </div>

      <div style={{ overflowX: "auto", marginTop: 16 }}>
        <div style={{ minWidth: 600 }}>
          {/* Header */}
          <div style={{ display: "grid", gridTemplateColumns: REPORT_CONTACT_GRID, columnGap: 12, borderBottom: "1px solid var(--pio-line)", padding: "8px 0" }}>
            {(hasConfidence ? ["ATOMS", "TYPE", "CATEGORIES", "DISTANCE", "CONFIDENCE"] : ["ATOMS", "TYPE", "CATEGORIES", "DISTANCE", ""]).map((col) => (
              <p key={col} style={{ ...REPORT_LABEL }}>{col}</p>
            ))}
          </div>
          {/* Rows */}
          {closestContacts.map((contact, i) => (
            <div key={contactKey(contact)}>
              <div style={{ display: "grid", gridTemplateColumns: REPORT_CONTACT_GRID, columnGap: 12, padding: "10px 0", alignItems: "start" }}>
                <p className="text-pio-sm" style={{ ...REPORT_MONO, color: "var(--pio-ink)" }}>
                  {contact.chain_a}:{contact.residue_name_a}{contact.residue_a}.{contact.atom_a} – {contact.chain_b}:{contact.residue_name_b}{contact.residue_b}.{contact.atom_b}
                </p>
                <div><span style={{ ...chipBase, ...contactChipStyle(contact.contact_type) }}>{contact.contact_type}</span></div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 3 }}>
                  {contact.contact_categories.length ? contact.contact_categories.map((cat) => (
                    <span key={cat} style={{ ...chipBase, ...contactChipStyle(cat) }}>{cat}</span>
                  )) : <span className="text-pio-sm" style={{ color: "var(--pio-graphite)" }}>—</span>}
                </div>
                <p className="text-pio-sm" style={{ ...REPORT_MONO, fontWeight: 600, color: "var(--pio-ink)" }}>{contact.distance_angstrom.toFixed(3)} Å</p>
                <div>
                  {contact.source_residue_confidence || contact.target_residue_confidence ? (
                    <ContactConfidenceBadge contact={contact} />
                  ) : null}
                </div>
              </div>
              {i < closestContacts.length - 1 && <div style={{ height: 1, background: "var(--pio-line)" }} />}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function ReportConfidenceSummary({ confidence, pae }: { confidence: ConfidenceSummary | null; pae: PaeSummary | null }) {
  if (!confidence && !pae) return null;
  return (
    <div style={{ paddingTop: 24, marginTop: 8, display: "grid", gap: 24, gridTemplateColumns: confidence && pae ? "1fr 1fr" : "1fr" }}>
      {confidence ? <ConfidenceReportCard confidence={confidence} /> : null}
      {pae ? <PaePanel pae={pae} /> : null}
    </div>
  );
}

function ConfidenceReportCard({ confidence }: { confidence: ConfidenceSummary }) {
  const categories: Array<[string, number, string]> = [
    ["Very high", confidence.very_high_count, "rgba(74,140,100,0.15)"],
    ["Confident", confidence.confident_count, "rgba(74,140,100,0.08)"],
    ["Low", confidence.low_count, "rgba(194,160,64,0.12)"],
    ["Very low", confidence.very_low_count, "rgba(255,100,80,0.1)"],
  ];

  return (
    <div>
      <h2 style={REPORT_H2}>Confidence Summary</h2>
      <p style={REPORT_SUB}>pLDDT distribution for predicted-structure interpretation.</p>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: 14 }}>
        <div style={REPORT_TILE}>
          <p style={REPORT_LABEL}>Average pLDDT</p>
          <p className="text-pio-5xl" style={{ ...REPORT_MONO, fontWeight: 700, color: "var(--pio-ink)", marginTop: 4, lineHeight: 1 }}>{confidence.average_plddt.toFixed(2)}</p>
        </div>
        <div style={REPORT_TILE}>
          <p style={REPORT_LABEL}>Low-confidence residues</p>
          <p className="text-pio-5xl" style={{ ...REPORT_MONO, fontWeight: 700, color: "var(--pio-ink)", marginTop: 4, lineHeight: 1 }}>{confidence.low_confidence_count.toLocaleString()}</p>
        </div>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: 8 }}>
        {categories.map(([label, value, bg]) => (
          <div key={label} style={{ ...REPORT_TILE, background: bg, display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <p style={{ ...REPORT_LABEL, color: "var(--pio-ink)" }}>{label}</p>
            <p className="text-pio-2xl" style={{ ...REPORT_MONO, fontWeight: 700, color: "var(--pio-ink)" }}>{value.toLocaleString()}</p>
          </div>
        ))}
      </div>
    </div>
  );
}

function EmptyWorkbenchState({
  onLoadExample,
}: {
  onLoadExample: (exampleId: ExampleId) => void;
}) {
  return (
    <div className="p-6">
      <h2 className="text-pio-4xl font-bold tracking-[-0.01em] text-[var(--pio-ink)]">
        Start a structure analysis
      </h2>
      <p className="mt-2 text-pio-lg leading-relaxed text-[var(--pio-graphite)]">
        Explore protein structures, contacts, ligands, and confidence in one browser workspace. Start with a
        structure file, PDB ID, AlphaFold accession, or sample structure.
      </p>
      <div className="mt-5 border-t border-[var(--pio-line)] pt-5">
        <ExampleGallery onLoadExample={onLoadExample} />
      </div>
    </div>
  );
}

function ExampleGallery({
  onLoadExample,
}: {
  onLoadExample: (exampleId: ExampleId) => void;
}) {
  return (
    <div>
      <h3 className="text-pio-2xl font-bold tracking-[-0.01em] text-[var(--pio-ink)]">Example Gallery</h3>
      <div className="mt-4 flex flex-col gap-3">
        {EXAMPLE_GALLERY.map((example) => (
          <article
            key={example.id}
            className="pio-gallery-card flex min-w-0 flex-col gap-3 rounded-[8px] bg-[#F5F5F5] p-4"
          >
            <div className="min-w-0">
              <h4 className="text-pio-xl font-bold leading-snug text-[var(--pio-ink)]">
                {example.title}
              </h4>
              <p className="mt-0.5 font-[family-name:var(--font-pio-mono)] text-pio-sm text-[var(--pio-graphite)]">
                {example.source}
              </p>
              <p className="mt-1.5 text-pio-md leading-[1.5] text-[var(--pio-graphite)]"
                style={{
                  display: "-webkit-box",
                  WebkitLineClamp: 3,
                  WebkitBoxOrient: "vertical",
                  overflow: "hidden",
                }}
              >
                {example.description}
              </p>
              <div className="mt-2 flex flex-wrap gap-1">
                {example.tags.map((tag) => (
                  <span
                    key={tag}
                    className="rounded-full px-[10px] py-[3px] text-pio-xs font-semibold"
                    style={{ background: tagBackground(tag), color: tagColor(tag) }}
                  >
                    {tag}
                  </span>
                ))}
              </div>
            </div>
            <button
              type="button"
              onClick={() => onLoadExample(example.id)}
              className="flex w-full items-center justify-center rounded-[12px] bg-[var(--pio-highlight)] py-[6px] text-pio-base font-semibold text-[var(--pio-highlight-text)] transition-colors hover:opacity-90"
            >
              Load
            </button>
          </article>
        ))}
      </div>
    </div>
  );
}

function QualityPanel({ analysis }: { analysis: AnalysisResponse | null }) {
  if (!analysis) {
    return null;
  }

  const veryCloseContacts = analysis.interaction_summary?.possible_clash_count ?? 0;
  const lowConfidence = analysis.confidence?.low_confidence_count ?? 0;
  const paeProvided = Boolean(analysis.pae);
  const hasLigands = analysis.summary.ligand_count > 0;
  const cards: Array<{
    label: string;
    value: string | number;
    description: string;
    tone: "amber" | "green" | "neutral";
    fullWidth?: boolean;
  }> = [
    {
      label: "VERY CLOSE CONTACTS",
      value: veryCloseContacts,
      description: "Atom pairs under 2 Å are review flags. They may include expected covalent geometry and are not proof of a steric clash.",
      tone: "amber",
    },
    {
      label: "LIGAND STATE",
      value: hasLigands ? analysis.summary.ligand_count : "None",
      description: hasLigands
        ? "Ligands are available for interaction review."
        : "No non-water ligands were detected in this structure.",
      tone: "green",
    },
    {
      label: "LOW-CONFIDENCE RESIDUES",
      value: analysis.confidence ? lowConfidence : "N/A",
      description: analysis.confidence
        ? "Low or very low pLDDT regions should not be over-interpreted."
        : "No pLDDT confidence data was detected for this structure.",
      tone: "green",
    },
    {
      label: "PAE SIDECAR",
      value: paeProvided ? "Provided" : "N/A",
      description: paeProvided
        ? "PAE summary is available in the PAE tab."
        : "PAE is usually relevant for AlphaFold-style predicted structures.",
      tone: "neutral",
      fullWidth: true,
    },
  ];

  const closeContactExamples = [
    ...(analysis.interaction_summary?.possible_clashes ?? []),
    ...analysis.contacts.filter((contact) => contact.distance_angstrom < 2),
  ]
    .filter((contact, index, rows) => rows.findIndex((row) => contactKey(row) === contactKey(contact)) === index)
    .slice(0, 6);

  return (
    <div>
      <h2 className="text-pio-4xl" style={{ fontWeight: 700, letterSpacing: "-0.015em", color: "var(--pio-ink)" }}>Quality</h2>
      <p className="text-pio-md" style={{ color: "var(--pio-graphite)", lineHeight: 1.5, marginTop: 4 }}>
        Practical validation signals from existing contact, ligand, confidence, and PAE data.
      </p>

      <div style={{
        marginTop: 12,
        background: "var(--pio-quality-amber-bg)",
        border: "1px solid var(--pio-quality-amber-border)",
        borderRadius: 10,
        padding: "10px 14px",
      }}>
        <p className="text-pio-sm" style={{ fontWeight: 400, color: "var(--pio-quality-amber-fg)", lineHeight: 1.5 }}>
          These are screening/review signals, not full crystallographic validation or chemical perception.
        </p>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: 12 }}>
        {cards.map((card) => (
          <QualityCheckCard key={card.label} {...card} />
        ))}
      </div>

      <div style={{ marginTop: 20, paddingTop: 16 }}>
        <h3 className="text-pio-2xl" style={{ fontWeight: 700, letterSpacing: "-0.01em", color: "var(--pio-ink)" }}>
          Close-Contact Examples
        </h3>
        <p className="text-pio-md" style={{ color: "var(--pio-graphite)", marginTop: 4 }}>
          Representative atom pairs under 2 Å. Review them in context before drawing a chemical conclusion.
        </p>

        {closeContactExamples.length ? (
          <div style={{ marginTop: 12, overflow: "hidden" }}>
            <div style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr auto",
              borderBottom: "1px solid var(--pio-line)",
              padding: "8px 0",
            }}>
              {["ATOM 1", "ATOM 2", "DISTANCE"].map((col) => (
                <p key={col} style={{
 fontWeight: 600, letterSpacing: "0.07em", color: "var(--pio-graphite)",
                  textAlign: col === "DISTANCE" ? "right" : "left",
                }}>{col}</p>
              ))}
            </div>
            {closeContactExamples.map((contact, i) => {
              const atom1 = `${contact.chain_a}:${contact.residue_name_a}${contact.residue_a}.${contact.atom_a}`;
              const atom2 = `${contact.chain_b}:${contact.residue_name_b}${contact.residue_b}.${contact.atom_b}`;
              const dist = `${parseFloat(String(contact.distance_angstrom)).toFixed(3)} Å`;
              return (
                <div key={contactKey(contact)} style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr auto",
                  padding: "10px 0",
                  borderBottom: i < closeContactExamples.length - 1 ? "1px solid var(--pio-line)" : "none",
                }}>
                  <span className="text-pio-sm" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 500, color: "var(--pio-ink)" }}>{atom1}</span>
                  <span className="text-pio-sm" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 500, color: "var(--pio-ink)" }}>{atom2}</span>
                  <span className="text-pio-sm" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 600, color: "var(--pio-ink)", textAlign: "right" }}>{dist}</span>
                </div>
              );
            })}
          </div>
        ) : (
          <div style={{ textAlign: "center", paddingTop: 24 }}>
            <ChainNodeIcon size={40} color="var(--pio-line-strong)" />
            <p className="text-pio-md" style={{ color: "var(--pio-graphite)", marginTop: 12 }}>No close contacts detected.</p>
          </div>
        )}
      </div>
    </div>
  );
}

function QualityCheckCard({
  label,
  value,
  description,
  tone,
  fullWidth,
}: {
  label: string;
  value: string | number;
  description: string;
  tone: "amber" | "green" | "neutral";
  fullWidth?: boolean;
}) {
  const bg = tone === "amber" ? "var(--pio-quality-amber-bg)" : tone === "green" ? "var(--pio-quality-green-bg)" : "var(--pio-paper)";
  const labelColor = tone === "amber" ? "var(--pio-quality-amber-fg)" : tone === "green" ? "var(--pio-quality-green-fg)" : "var(--pio-graphite)";
  const valueColor = tone === "amber" ? "var(--pio-quality-amber-fg)" : tone === "green" ? "var(--pio-quality-green-fg)" : "var(--pio-ink)";
  const descColor = tone === "amber" ? "var(--pio-quality-amber-fg-soft)" : tone === "green" ? "var(--pio-quality-green-fg-soft)" : "var(--pio-graphite)";

  return (
    <div style={{ background: bg, borderRadius: 12, padding: "14px 16px", overflow: "hidden", gridColumn: fullWidth ? "1 / -1" : undefined }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
        <p className="text-pio-3xs" style={{ fontWeight: 600, letterSpacing: "0.07em", color: labelColor, lineHeight: 1.3 }}>{label}</p>
        <span className="text-pio-4xl" style={{ fontWeight: 700, color: valueColor, lineHeight: 1.1, marginLeft: 8, flexShrink: 0 }}>{value}</span>
      </div>
      <p className="text-pio-sm" style={{ lineHeight: 1.5, marginTop: 8, color: descColor }}>{description}</p>
    </div>
  );
}

function RunHistoryTimeline({
  savedRuns,
  onLoadRun,
}: {
  savedRuns: SavedRunMeta[];
  onLoadRun: (id: string) => void;
}) {
  const SOURCE_LABEL: Record<string, string> = { rcsb: "RCSB", alphafold: "AlphaFold", upload: "Upload" };
  return (
    <div>
      <h2 className="text-pio-4xl" style={{ fontWeight: 700, letterSpacing: "-0.015em", color: "var(--pio-ink)" }}>
        Run History
      </h2>
      <p className="text-pio-md" style={{ color: "var(--pio-graphite)", lineHeight: 1.5, marginTop: 4, marginBottom: 16 }}>
        {savedRuns.length} saved run{savedRuns.length !== 1 ? "s" : ""} in this workspace.
      </p>
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {savedRuns.map((run, i) => (
          <div
            key={run.id}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 12,
              padding: "10px 14px",
              borderRadius: 10,
              border: "1px solid var(--pio-line)",
              background: "var(--pio-paper)",
            }}
          >
            <div
              style={{
                width: 28,
                height: 28,
                borderRadius: "50%",
                background: "rgba(199,217,236,0.4)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                flexShrink: 0,

                fontWeight: 700,
                color: "var(--pio-highlight)",
              }}
            >
              {i + 1}
            </div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span className="text-pio-base" style={{ fontWeight: 600, color: "var(--pio-ink)" }}>{run.name}</span>
                <span className="pio-badge pio-badge-metadata text-pio-3xs" style={{ }}>
                  {SOURCE_LABEL[run.source] ?? run.source}
                </span>
                {run.hasConfidence && (
                  <span className="pio-badge pio-badge-predicted text-pio-3xs" style={{ }}>pLDDT</span>
                )}
                {!run.hasStructureText && (
                  <span className="pio-badge pio-badge-caution text-pio-3xs" style={{ }}>no 3D</span>
                )}
              </div>
              <div className="text-pio-xs" style={{ display: "flex", gap: 12, marginTop: 3, color: "var(--pio-graphite)" }}>
                <span>{relativeTime(run.savedAt)}</span>
                <span>{run.cutoff.toFixed(1)} Å cutoff</span>
                <span>{run.summary.chain_count}ch · {run.summary.residue_count}res · {run.summary.contact_count}ct
                  {run.summary.ligand_count > 0 ? ` · ${run.summary.ligand_count}lig` : ""}
                </span>
              </div>
            </div>
            <button
              type="button"
              onClick={() => onLoadRun(run.id)}
              style={{
                flexShrink: 0,
                padding: "5px 12px",
                borderRadius: 8,
                background: "var(--pio-highlight)",
                color: "var(--pio-highlight-text)",

                fontWeight: 600,
                border: "none",
                cursor: "pointer",
              }}
            >
              Load
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

function ProvenancePanel({ provenance, showExport = true }: { provenance: ProvenanceRecord | null; showExport?: boolean }) {
  if (!provenance) {
    return (
      <div>
        <h2 className="text-pio-4xl" style={{ fontWeight: 700, letterSpacing: "-0.015em", color: "var(--pio-ink)" }}>Methods And Provenance</h2>
        <p className="text-pio-md" style={{ color: "var(--pio-graphite)", lineHeight: 1.5, marginTop: 4 }}>
          Run an analysis to generate reproducibility details for the current structure.
        </p>
      </div>
    );
  }

  const MONO: React.CSSProperties = { fontFamily: "var(--font-pio-mono)", fontWeight: 500 };

  type CardDef = { label: string; value: string; style?: React.CSSProperties; faded?: boolean; fullWidth?: boolean };
  const cards: CardDef[] = [
    { label: "INPUT SOURCE", value: provenance.inputSource },
    { label: "SOURCE ID", value: provenance.sourceId, style: { ...MONO, textTransform: "uppercase" } },
    { label: "FILE", value: provenance.fileName, style: MONO },
    { label: "FORMAT", value: provenance.fileFormat, style: MONO },
    { label: "CUTOFF", value: `${provenance.contactCutoffAngstrom} Å`, style: MONO },
    { label: "STRUCTURE TYPE", value: provenance.structureKind.charAt(0).toUpperCase() + provenance.structureKind.slice(1) },
    { label: "PAE SIDECAR", value: provenance.paeProvided ? "Provided" : "Not provided", faded: !provenance.paeProvided },
    { label: "APP VERSION", value: provenance.appVersion, style: MONO },
    { label: "ANALYZED", value: new Date(provenance.analysisTimestamp).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }) },
    { label: "PARSER", value: provenance.parser, fullWidth: true },
    { label: "CONTACT METHOD", value: provenance.contactMethod, fullWidth: true },
  ];

  const hasWarnings = provenance.warnings.length > 0;

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
        <h2 className="text-pio-4xl" style={{ fontWeight: 700, letterSpacing: "-0.015em", color: "var(--pio-ink)", flex: 1, minWidth: 0 }}>
          Methods And Provenance
        </h2>
        {showExport ? (
          <button
            type="button"
            onClick={() => downloadText(JSON.stringify(provenance, null, 2), `${baseExportName(provenance.fileName) || "analysis"}-provenance.json`, "application/json;charset=utf-8")}
            style={{ background: "var(--pio-line-strong)", border: "none", borderRadius: "50%", width: 30, height: 30, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, marginLeft: 12, color: "var(--pio-ink)" }}
            title="Export provenance JSON"
          >
            <Download size={14} />
          </button>
        ) : null}
      </div>

      <p className="text-pio-md" style={{ color: "var(--pio-graphite)", lineHeight: 1.5, marginTop: 4 }}>
        Reproducibility details for the current analysis. These values describe how the displayed contacts,
        ligand summaries, confidence warnings, and quality checks were generated.
      </p>
      <p className="text-pio-base" style={{ color: "var(--pio-graphite)", marginTop: 10 }}>
        Analysis generated with Gemmi parsing and distance-based contact search.
      </p>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8, marginTop: 16 }}>
        {cards.map((card) => (
          <div key={card.label} style={{
            background: "var(--pio-paper)",
            borderRadius: 12,
            padding: "12px 14px",
            overflow: "hidden",
            gridColumn: card.fullWidth ? "1 / -1" : undefined,
          }}>
            <p className="text-pio-3xs" style={{ fontWeight: 600, letterSpacing: "0.07em", color: "var(--pio-graphite)" }}>{card.label}</p>
            <p style={{
              fontSize: card.style?.fontSize ?? 13,
              fontWeight: card.style?.fontWeight ?? 500,
              fontFamily: card.style?.fontFamily ?? "inherit",
              textTransform: card.style?.textTransform,
              color: card.faded ? "var(--pio-graphite)" : "var(--pio-ink)",
              marginTop: 6,
              overflowWrap: "break-word",
              lineHeight: 1.4,
            }}>
              {card.value}
            </p>
          </div>
        ))}
      </div>

      <div style={{
        marginTop: 16,
        background: hasWarnings ? "var(--pio-quality-amber-bg)" : "var(--pio-quality-green-bg)",
        border: `1px solid ${hasWarnings ? "var(--pio-quality-amber-border)" : "var(--pio-quality-green-border)"}`,
        borderRadius: 10,
        padding: "12px 14px",
      }}>
        <p className="text-pio-3xs" style={{ fontWeight: 600, letterSpacing: "0.07em", color: hasWarnings ? "var(--pio-quality-amber-fg)" : "var(--pio-quality-green-fg)" }}>
          RECORDED WARNINGS
        </p>
        {hasWarnings ? (
          <ul style={{ marginTop: 6, paddingLeft: 16 }}>
            {provenance.warnings.map((warning) => (
              <li key={warning} className="text-pio-sm" style={{ color: "var(--pio-quality-amber-fg-soft)", lineHeight: 1.5 }}>{warning}</li>
            ))}
          </ul>
        ) : (
          <p className="text-pio-sm" style={{ color: "var(--pio-quality-green-fg-soft)", lineHeight: 1.5, marginTop: 6 }}>
            No parser, contact, confidence, or PAE warnings were recorded for this analysis.
          </p>
        )}
      </div>
    </div>
  );
}

function elapsedMs(startedAt: number) {
  return Math.round((performance.now() - startedAt) * 100) / 100;
}

function logTiming(label: string, startedAt: number, details: Record<string, number | string>) {
  const total_ms = elapsedMs(startedAt);
  console.info(`[protein.io timing] ${label}`, {
    total_ms,
    ...details,
  });

  // Also send to performance monitor if enabled
  logPerformanceMetric(label, total_ms, details);
}

function downloadCsv(csv: string, filename: string) {
  downloadText(csv, filename, "text/csv;charset=utf-8");
}

function downloadText(text: string, filename: string, type: string) {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  URL.revokeObjectURL(url);
}

function baseExportName(fileName: string) {
  return fileName.replace(/\.[^.]+$/, "");
}

function isStructureFile(fileName: string) {
  return /\.(pdb|cif|mmcif)$/i.test(fileName);
}

function formatFromFileName(fileName: string): StructureFileFormat {
  return /\.(cif|mmcif)$/i.test(fileName) ? "cif" : "pdb";
}

function defaultUploadName(format: StructureFileFormat): string {
  return format === "cif" ? "uploaded.cif" : "uploaded.pdb";
}

function contentTypeForFormat(format: StructureFileFormat): string {
  return format === "cif" ? "chemical/x-mmcif" : "chemical/x-pdb";
}

function buildProvenanceRecord({
  analysis,
  inputSource,
  fileName,
  structureFormat,
  cutoff,
  analysisTimestamp,
  paeFileName,
}: {
  analysis: AnalysisResponse;
  inputSource: InputSource;
  fileName: string;
  structureFormat: StructureFileFormat;
  cutoff: number;
  analysisTimestamp: string | null;
  paeFileName: string;
}): ProvenanceRecord {
  const metadata = analysis.metadata;
  const sourceId =
    metadata?.pdb_id ??
    metadata?.uniprot_id ??
    (inputSource === "sample" ? "bundled sample" : fileName || "uploaded structure");
  const structureKind =
    metadata?.source === "alphafold" || analysis.confidence
      ? "predicted"
      : metadata?.source === "rcsb"
        ? "experimental"
        : "uploaded coordinates";

  return {
    inputSource,
    sourceId,
    fileName: fileName || defaultUploadName(structureFormat),
    fileFormat: structureFormat === "cif" ? "mmCIF" : "PDB",
    parser: "Gemmi via backend parser",
    contactCutoffAngstrom: cutoff,
    contactMethod: "Distance-based heavy-atom contacts using Gemmi NeighborSearch",
    appVersion: APP_VERSION,
    analysisTimestamp: analysisTimestamp ?? new Date().toISOString(),
    warnings: analysis.warnings,
    paeProvided: Boolean(analysis.pae || paeFileName),
    structureKind,
  };
}

function formatTimestamp(timestamp: string) {
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(timestamp));
}

function GlobalScoresOverview({ scores }: { scores: NonNullable<AnalysisResponse["global_scores"]> }) {
  const items: { label: string; value: number | null; unit?: string; tip: string }[] = [
    { label: "pTM",      value: scores.ptm,      tip: "Template modelling score for the full complex (0–1; higher is better)." },
    { label: "ipTM",     value: scores.iptm,     tip: "Interface template modelling score — quality of predicted inter-chain contacts (0–1)." },
    { label: "mean PDE", value: scores.pde_mean, unit: "Å", tip: "Mean predicted distance error across all residue pairs (Å; lower is better)." },
  ].filter((i) => i.value != null);

  if (!items.length) return null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <p className="text-pio-2xs font-semibold uppercase tracking-[0.07em] text-[var(--pio-graphite)]">Global scores</p>
      <div style={{ display: "flex", gap: 8 }}>
        {items.map(({ label, value, unit, tip }) => (
          <div key={label} title={tip} style={{ flex: 1, display: "flex", flexDirection: "column", background: "var(--pio-lavender-pale)", borderRadius: 12, padding: "10px 12px" }}>
            <p className="text-pio-2xs font-semibold uppercase tracking-[0.07em] text-[var(--pio-lavender-deep)]">{label}</p>
            <p className="mt-0.5 font-[family-name:var(--font-pio-mono)] text-pio-xl font-bold leading-none text-[var(--pio-ink)]">
              {value != null ? value.toFixed(3) : "—"}
              {unit && <span className="ml-0.5 text-pio-2xs font-normal text-[var(--pio-graphite)]">{unit}</span>}
            </p>
          </div>
        ))}
      </div>
      {Object.keys(scores.chain_iptm ?? {}).length > 1 && (
        <div style={{ background: "var(--pio-paper)", borderRadius: 10, padding: "8px 12px" }}>
          <p className="mb-1.5 text-pio-2xs font-semibold uppercase tracking-[0.07em] text-[var(--pio-graphite)]">Per-chain ipTM</p>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {Object.entries(scores.chain_iptm).map(([chain, val]) => (
              <span key={chain} className="pio-badge pio-badge-predicted">{chain}: {val.toFixed(3)}</span>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function SummaryCards({ analysis }: { analysis: AnalysisResponse | null }) {
  const summary = analysis?.summary;
  const items: [string, number, string][] = [
    ["ATOMS", summary?.atom_count ?? 0, "Coordinate records parsed from the structure file."],
    ["PROTEIN RESIDUES", summary?.residue_count ?? 0, "Amino acid residues counted across chains."],
    ["CHAINS", summary?.chain_count ?? 0, "Distinct protein chains in the structure."],
    ["LIGANDS", summary?.ligand_count ?? 0, "Non-water hetero residues detected."],
    ["CONTACTS", summary?.contact_count ?? 0, "Residue and ligand contacts under cutoff."],
  ];

  return (
    <div>
      <div className="grid grid-cols-3 gap-2">
        {items.map(([label, value, description]) => (
          <div
            key={label}
            className="rounded-[10px] bg-[var(--pio-paper)] px-[14px] py-3"
          >
            <p className="text-pio-2xs font-bold uppercase tracking-[0.08em] text-[var(--pio-graphite)]">{label}</p>
            <p className="mt-1 font-[family-name:var(--font-pio-mono)] text-pio-4xl font-bold leading-none text-[var(--pio-ink)]">
              {value.toLocaleString()}
            </p>
            <p className="mt-1.5 text-pio-2xs leading-[1.4] text-[var(--pio-graphite)] opacity-80">{description}</p>
          </div>
        ))}
      </div>
    </div>
  );
}

function toTitleCase(str: string): string {
  return str.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
}

function formatDepositedDate(raw: string | null): string | null {
  if (!raw) return null;
  const match = raw.match(/^\d{4}-\d{2}-\d{2}/);
  return match ? match[0] : raw;
}

function MetadataPanel({ metadata }: { metadata: StructureMetadata | null }) {
  if (!metadata || metadata.source === "upload") {
    return null;
  }

  const isAlphaFold = metadata.source === "alphafold";
  type MetaRow = { label: string; value: string | number | null; mono?: boolean };

  const rcsbRows: MetaRow[] = [
    { label: "PDB ID", value: metadata.pdb_id, mono: true },
    { label: "STATUS", value: metadata.status ? toTitleCase(metadata.status) : null },
    { label: "METHOD", value: metadata.method ? toTitleCase(metadata.method) : null },
    {
      label: "RESOLUTION",
      value: metadata.resolution_angstrom != null ? `${metadata.resolution_angstrom.toFixed(2)} Å` : null,
      mono: true,
    },
    { label: "ORGANISM", value: metadata.organism ? toTitleCase(metadata.organism) : null },
    { label: "ENTITIES", value: metadata.entity_count },
    { label: "DEPOSITED", value: formatDepositedDate(metadata.deposition_date), mono: true },
  ];

  const alphaFoldRows: MetaRow[] = [
    { label: "UNIPROT", value: metadata.uniprot_id, mono: true },
    { label: "METHOD", value: "Predicted model" },
    { label: "ORGANISM", value: metadata.organism ? toTitleCase(metadata.organism) : null },
    { label: "MODEL VERSION", value: metadata.model_version, mono: true },
    { label: "MODEL DATE", value: formatDepositedDate(metadata.deposition_date), mono: true },
    { label: "ENTITIES", value: metadata.entity_count },
  ];

  const rows = (isAlphaFold ? alphaFoldRows : rcsbRows).filter((r) => r.value != null);

  return (
    <div>
      {/* Metadata grid */}
      <div
        style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "6px 24px" }}
      >
        {rows.map((row) => (
          <div key={row.label} className="cursor-pointer rounded-[6px] px-2 py-1.5 transition-colors hover:bg-[var(--pio-sky)]">
            <p className="text-pio-2xs font-semibold uppercase tracking-[0.07em] text-[var(--pio-graphite)]">{row.label}</p>
            {row.mono ? (
              <p className="mt-0.5 font-mono text-pio-sm font-medium text-[var(--pio-ink)]">{row.value}</p>
            ) : (
              <p className="mt-0.5 text-pio-base font-medium text-[var(--pio-ink)]">{row.value}</p>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

function ConfidencePanel({
  confidence,
  residueConfidences,
  colorMode,
  onColorModeChange,
}: {
  confidence: ConfidenceSummary | null;
  residueConfidences: ResidueConfidence[];
  colorMode: ViewerColorMode;
  onColorModeChange: (mode: ViewerColorMode) => void;
}) {
  if (!confidence) {
    return null;
  }

  const categories = [
    ["Very high", confidence.very_high_count, "var(--pio-lavender)"],
    ["Confident", confidence.confident_count, "var(--pio-lavender-pale)"],
    ["Low", confidence.low_count, "var(--pio-amber)"],
    ["Very low", confidence.very_low_count, "var(--pio-coral)"],
  ] as const;

  return (
    <div>
      <h2 className="pio-section-title">Predicted confidence</h2>
      <p className="pio-section-copy mt-1">
        pLDDT values were read from residue B-factors for this predicted structure.
      </p>

      {/* Stat tiles */}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8, marginTop: 16 }}>
        <div style={{ background: "var(--pio-paper)", borderRadius: 10, padding: "12px 14px" }}>
          <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.08em", color: "var(--pio-graphite)", textTransform: "uppercase" }}>Average pLDDT</p>
          <p className="text-pio-4xl" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 700, marginTop: 4, color: "var(--pio-lavender-deep)", lineHeight: 1 }}>{confidence.average_plddt.toFixed(2)}</p>
        </div>
        <div style={{ background: "var(--pio-paper)", borderRadius: 10, padding: "12px 14px" }}>
          <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.08em", color: "var(--pio-graphite)", textTransform: "uppercase" }}>Residues</p>
          <p className="text-pio-4xl" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 700, marginTop: 4, color: "var(--pio-ink)", lineHeight: 1 }}>{confidence.residue_count}</p>
        </div>
        <div style={{ background: "var(--pio-paper)", borderRadius: 10, padding: "12px 14px" }}>
          <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.08em", color: "var(--pio-graphite)", textTransform: "uppercase" }}>Low confidence</p>
          <p className="text-pio-4xl" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 700, marginTop: 4, color: "var(--pio-amber-deep)", lineHeight: 1 }}>{confidence.low_confidence_count}</p>
        </div>
      </div>

      {/* Category tiles */}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: 8 }}>
        {categories.map(([label, count, color]) => (
          <div key={label} style={{ background: "var(--pio-paper)", borderRadius: 10, padding: "12px 14px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ width: 10, height: 10, borderRadius: "50%", background: color, flexShrink: 0 }} />
              <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.08em", color: "var(--pio-graphite)", textTransform: "uppercase" }}>{label}</p>
            </div>
            <p className="text-pio-4xl" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 700, marginTop: 4, color: "var(--pio-ink)", lineHeight: 1 }}>{count}</p>
          </div>
        ))}
      </div>

      {/* Color mode toggle */}
      <div style={{ display: "flex", alignItems: "center", gap: 16, marginTop: 20 }}>
        <div style={{ display: "flex", gap: 4 }}>
          {(["structure", "plddt"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              onClick={() => onColorModeChange(mode)}
              style={{
                height: 32, borderRadius: 20, padding: "0 14px", fontWeight: 600,
                background: colorMode === mode ? "var(--pio-ink)" : "var(--pio-paper)",
                color: colorMode === mode ? "var(--pio-white)" : "var(--pio-graphite)",
                border: "none", cursor: "pointer", transition: "background 0.15s, color 0.15s",
              }}
            >
              {mode === "plddt" ? "pLDDT" : "Structure"}
            </button>
          ))}
        </div>
        <p className="text-pio-xs" style={{ color: "var(--pio-graphite)" }}>{residueConfidences.length} residues</p>
      </div>
    </div>
  );
}

function PaePanel({ pae }: { pae: PaeSummary | null }) {
  if (!pae) {
    return null;
  }

  const items = [
    ["Residues", pae.residue_count],
    ["Mean PAE", `${pae.mean_predicted_aligned_error.toFixed(2)} A`],
    ["Max PAE", `${pae.max_predicted_aligned_error.toFixed(2)} A`],
    [`Pairs >= ${pae.high_error_threshold.toFixed(1)} A`, pae.high_error_pair_count],
  ];

  return (
    <div className="pio-panel p-4">
      <h2 className="pio-section-title">PAE sidecar</h2>
      <p className="pio-section-copy mt-1">
        Predicted aligned error summary from the uploaded JSON sidecar.
      </p>
      <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
        {items.map(([label, value]) => (
          <div key={label} className="pio-kv-card">
            <p className="pio-label">{label}</p>
            <p className="pio-value mt-1 text-sm">{value}</p>
          </div>
        ))}
      </div>
    </div>
  );
}

function InteractionSummaryPanel({ summary }: { summary: InteractionSummary | null }) {
  if (!summary) return null;

  const MONO: React.CSSProperties = { fontFamily: "var(--font-pio-mono)" };

  const metrics: Array<[string, number]> = [
    ["Protein-Protein", summary.protein_protein_count ?? 0],
    ["Protein-Ligand", summary.protein_ligand_count ?? 0],
    ["Protein-Water", summary.protein_water_count ?? 0],
    ["Ligand-Water", summary.ligand_water_count ?? 0],
    ["Inter-Chain", summary.inter_chain_count ?? 0],
    ["Very Close", summary.possible_clash_count ?? 0],
  ];

  return (
    <div>
      <h2 className="text-pio-2xl" style={{ fontWeight: 700, color: "var(--pio-ink)", letterSpacing: "-0.015em" }}>Ligand Interaction Summary</h2>
      <p className="text-pio-md" style={{ color: "var(--pio-graphite)", lineHeight: 1.5, marginTop: 4 }}>
        Distance-based contact categories and top contact participants.
      </p>

      {/* Metric cards — 3-col grid */}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 8, marginTop: 16 }}>
        {metrics.map(([label, value]) => (
          <div
            key={label}
            style={{ background: "var(--pio-paper)", borderRadius: 10, padding: "12px 14px" }}
          >
            <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.08em", color: "var(--pio-graphite)", textTransform: "uppercase" }}>{label}</p>
            <p className="text-pio-5xl" style={{ ...MONO, fontWeight: 700, color: "var(--pio-ink)", marginTop: 4, lineHeight: 1 }}>
              {value.toLocaleString()}
            </p>
          </div>
        ))}
      </div>

      {/* Top residue lists — 2-col */}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8, marginTop: 8 }}>
        <TopContactList title="Top Residues" rows={summary.top_contacting_residues.map((r) => [`${r.chain_id}:${r.residue_name}${r.residue_number}`, r.contact_count])} />
        <TopContactList title="Top Residues" rows={summary.top_contacting_ligands.map((l) => [`${l.name} ${l.chain_id}:${l.residue_number}`, l.contact_count])} />
      </div>
    </div>
  );
}

function LigandInteractionPanel({
  ligandInteractions,
  onExport,
}: {
  ligandInteractions: LigandInteractionSummary[];
  onExport: () => void;
}) {
  if (!ligandInteractions.length) return null;

  const MONO: React.CSSProperties = { fontFamily: "var(--font-pio-mono)" };

  return (
    <div>
      {/* Heading row */}
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <h3 className="text-pio-xl" style={{ fontWeight: 700, color: "var(--pio-ink)" }}>Ligand Interaction Summary</h3>
        <button
          type="button"
          onClick={onExport}
          style={{ background: "var(--pio-sky)", border: "none", borderRadius: "50%", width: 30, height: 30, display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, color: "var(--pio-highlight)" }}
          title="Export ligand CSV"
        >
          <Download size={14} />
        </button>
      </div>
      <p className="text-pio-base" style={{ color: "var(--pio-graphite)", lineHeight: 1.5, marginTop: 4 }}>
        Per-ligand contact counts, closest atom pair, contacting residues, and distance distribution.
      </p>

      {/* Scrollable table */}
      <div style={{ overflowX: "auto", marginTop: 12 }}>
        <div style={{ minWidth: 1050 }}>
          {/* Header */}
          <div style={{ display: "grid", gridTemplateColumns: "repeat(8, 1fr)", columnGap: 12, borderBottom: "1px solid var(--pio-line)", padding: "8px 0" }}>
            {["LIGAND","CONTACTS","PROTEIN","WATER","VERY CLOSE","CLOSEST","TOP RESIDUES","BUCKETS"].map((col) => (
              <p key={col} className="text-pio-3xs" style={{ fontWeight: 600, letterSpacing: "0.07em", color: "var(--pio-graphite)" }}>{col}</p>
            ))}
          </div>
          {ligandInteractions.map((ligand, i) => (
            <div key={`${ligand.name}-${ligand.chain_id}-${ligand.residue_number}`}>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(8, 1fr)", columnGap: 12, padding: "10px 0", alignItems: "start" }}>
                <p className="text-pio-sm" style={{ ...MONO, color: "var(--pio-ink)" }}>{ligand.name} {ligand.chain_id}:{ligand.residue_number}</p>
                <p className="text-pio-base" style={{ ...MONO, fontWeight: 500, color: "var(--pio-ink)" }}>{ligand.contact_count}</p>
                <p className="text-pio-base" style={{ ...MONO, fontWeight: 500, color: "var(--pio-ink)" }}>{ligand.protein_contact_count}</p>
                <p className="text-pio-base" style={{ ...MONO, fontWeight: 500, color: "var(--pio-ink)" }}>{ligand.water_contact_count}</p>
                <p className="text-pio-base" style={{ ...MONO, fontWeight: 500, color: "var(--pio-ink)" }}>{ligand.possible_clash_count}</p>
                <div>
                  {ligand.closest_contact && ligand.closest_distance_angstrom !== null ? (
                    <>
                      <p className="text-pio-xs" style={{ ...MONO, fontWeight: 700, color: "var(--pio-ink)" }}>{ligand.closest_distance_angstrom.toFixed(3)} Å</p>
                      <p className="text-pio-3xs" style={{ ...MONO, color: "var(--pio-graphite)", marginTop: 2 }}>{ligand.closest_contact.atom_a}–{ligand.closest_contact.atom_b}</p>
                    </>
                  ) : <p className="text-pio-sm" style={{ color: "var(--pio-graphite)" }}>—</p>}
                </div>
                <p className="text-pio-xs" style={{ ...MONO, color: "var(--pio-graphite)", maxWidth: 180, overflowWrap: "break-word" }}>
                  {ligand.contacting_residues.length
                    ? ligand.contacting_residues.map(r => `${r.chain_id}:${r.residue_name}${r.residue_number}(${r.contact_count})`).join(", ")
                    : "—"}
                </p>
                <p className="text-pio-xs" style={{ ...MONO, color: "var(--pio-ink)" }}>
                  {"<2:"}{ligand.distance_distribution.under_2_angstrom}{" / 2–3:"}{ligand.distance_distribution.two_to_3_angstrom}{" / 3–4:"}{ligand.distance_distribution.three_to_4_angstrom}{" / >4:"}{ligand.distance_distribution.over_4_angstrom}
                </p>
              </div>
              {i < ligandInteractions.length - 1 && <div style={{ height: 1, background: "var(--pio-line)" }} />}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

function TopContactList({ title, rows }: { title: string; rows: Array<[string, number]> }) {
  const MONO: React.CSSProperties = { fontFamily: "var(--font-pio-mono)" };
  return (
    <div style={{ background: "var(--pio-paper)", borderRadius: 10, padding: "12px 14px" }}>
      <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.08em", color: "var(--pio-graphite)", textTransform: "uppercase", marginBottom: 8 }}>{title}</p>
      {rows.length ? rows.map(([label, count]) => (
        <div key={label} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "3px 0" }}>
          <span className="text-pio-sm" style={{ ...MONO, color: "var(--pio-ink)" }}>{label}</span>
          <span className="text-pio-sm" style={{ ...MONO, fontWeight: 700, color: "var(--pio-ink)" }}>{count}</span>
        </div>
      )) : (
        <p className="text-pio-sm" style={{ color: "var(--pio-graphite)" }}>—</p>
      )}
    </div>
  );
}

function ContactCategoryFilter({
  value,
  onChange,
  showLowConfidence,
}: {
  value: ContactFilter;
  onChange: (value: ContactFilter) => void;
  showLowConfidence: boolean;
}) {
  const options: Array<[ContactFilter, string]> = [
    ["all", "All"],
    ["protein-protein", "Protein-protein"],
    ["protein-ligand", "Protein-ligand"],
    ["protein-water", "Protein-water"],
    ["ligand-water", "Ligand-water"],
    ["inter-chain", "Inter-chain"],
    ["very-close-contact", "Very close"],
  ];
  if (showLowConfidence) {
    options.push(["low-confidence", "Low-confidence"]);
  }

  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 12 }}>
      {options.map(([option, label]) => (
        <button
          key={option}
          type="button"
          onClick={() => onChange(option)}
          style={{
            borderRadius: 10,
            padding: "8px 18px",

            fontWeight: 500,
            lineHeight: 1,
            border: "none",
            background: value === option ? "rgba(199,217,236,0.5)" : "var(--pio-paper)",
            color: value === option ? "var(--pio-highlight)" : "var(--pio-graphite)",
            transition: "background 150ms, color 150ms",
          }}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

function ContactConfidenceSummary({
  lowConfidenceContactCount,
  totalContactCount,
}: {
  lowConfidenceContactCount: number;
  totalContactCount: number;
}) {
  const percent = totalContactCount > 0 ? Math.round((lowConfidenceContactCount / totalContactCount) * 100) : 0;

  return (
    <div style={{ display: "flex", alignItems: "baseline", flexWrap: "wrap", gap: "6px 10px", background: "var(--pio-amber-pale)", borderRadius: 10, padding: "10px 14px", marginTop: 12 }}>
      <span className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.08em", textTransform: "uppercase" as const, color: "var(--pio-amber-deep)", flexShrink: 0 }}>Low-confidence</span>
      <span className="text-pio-2xl" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 700, color: "var(--pio-amber-deep)", flexShrink: 0 }}>{lowConfidenceContactCount}</span>
      <span className="text-pio-sm" style={{ color: "var(--pio-amber-deep)", opacity: 0.5 }}>of {totalContactCount} contacts ({percent}%) — either residue has low or very-low pLDDT. Treat as review targets.</span>
    </div>
  );
}

const CHAIN_GRID = "1fr 1fr 1fr";

function ChainNodeIcon({ size = 20, color = "#636860" }: { size?: number; color?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <circle cx="7" cy="7" r="4.5" stroke={color} strokeWidth="1.4" />
      <circle cx="13" cy="13" r="4.5" stroke={color} strokeWidth="1.4" />
      <line x1="7" y1="11.5" x2="13" y2="8.5" stroke={color} strokeWidth="1.2" strokeLinecap="round" opacity="0.5" />
    </svg>
  );
}

function ChainTable({
  chains,
  selection,
  onSelect,
}: {
  chains: ChainSummary[];
  selection: ViewerSelection | null;
  onSelect: (chain: ChainSummary) => void;
}) {
  return (
    <div className="min-w-0">
      {/* Heading */}
      <h2 className="text-pio-3xl font-bold text-[var(--pio-ink)]">Chains</h2>
      <p className="mt-1 text-pio-md leading-[1.5] text-[var(--pio-graphite)]">Protein residue and atom counts grouped by chain.</p>

      {chains.length ? (
        <div className="mt-4">
          {/* Header row */}
          <div
            className="border-b border-[var(--pio-line)] px-3 pb-2"
            style={{ display: "grid", gridTemplateColumns: CHAIN_GRID }}
          >
            {["CHAIN", "RESIDUES", "ATOMS"].map((col) => (
              <p key={col} className="text-pio-2xs font-semibold uppercase tracking-[0.07em] text-[var(--pio-graphite)]">{col}</p>
            ))}
          </div>

          {/* Data rows — dividers are separate elements so selection card stays clean */}
          <div className="flex flex-col">
            {chains.map((chain, i) => {
              const selected = selection?.kind === "chain" && selection.chainId === chain.id;
              return (
                <div key={chain.id}>
                  <div
                    role="button"
                    tabIndex={0}
                    aria-pressed={selected}
                    onClick={() => onSelect(chain)}
                    onKeyDown={(e) => handleSelectableRowKeyDown(e, () => onSelect(chain))}
                    className={`cursor-pointer rounded-[8px] transition-colors duration-150 ${
                      selected ? "" : "hover:bg-[var(--pio-paper)]"
                    }`}
                    style={{
                      display: "grid",
                      gridTemplateColumns: CHAIN_GRID,
                      alignItems: "center",
                      padding: "12px",
                      border: `2px solid ${selected ? "var(--pio-highlight)" : "transparent"}`,
                      background: selected ? "var(--pio-row-selection-bg)" : undefined,
                    }}
                  >
                    <p className="text-pio-xl font-semibold text-[var(--pio-ink)]">{chain.id}</p>
                    <p className="font-mono text-pio-lg font-medium text-[var(--pio-ink)]">{chain.residue_count.toLocaleString()}</p>
                    <p className="font-mono text-pio-lg font-medium text-[var(--pio-ink)]">{chain.atom_count.toLocaleString()}</p>
                  </div>
                  {i < chains.length - 1 && (
                    <div className="mx-3 h-px bg-[var(--pio-line)]" />
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="mt-8 flex flex-col items-center">
          <ChainNodeIcon size={40} color="var(--pio-line-strong)" />
          <p className="mt-3 text-center text-pio-md text-[var(--pio-graphite)]">No chains detected in this structure.</p>
        </div>
      )}
    </div>
  );
}

// ─── FloatingLigandPanel ────────────────────────────────────────────────────

function FloatingLigandPanel({
  ligand,
  interaction,
  contacts,
  viewerRef,
  onClose,
  onExport,
}: {
  ligand: LigandSummary;
  interaction: LigandInteractionSummary | null;
  contacts: ContactRecord[];
  viewerRef: React.RefObject<HTMLDivElement | null>;
  onClose: () => void;
  onExport: (i: LigandInteractionSummary) => void;
}) {
  const [minimized, setMinimized] = useState(false);
  const [showAllContacts, setShowAllContacts] = useState(false);
  const [pos, setPos] = useState<{ x: number; y: number }>({ x: 16, y: 16 });
  const [containerW, setContainerW] = useState(400);
  const dragging = useRef(false);
  const dragOffset = useRef<{ dx: number; dy: number }>({ dx: 0, dy: 0 });
  const panelRef = useRef<HTMLDivElement | null>(null);

  const MAX_PANEL_W = 327;
  const SELECTION_BAR_H = 0;
  const SIDE_PAD = 6;
  const PANEL_BODY_H = 420;
  const PANEL_HEADER_H = 40;
  // Panel width adapts to viewer column so it never overflows at narrow desktop sizes
  const PANEL_W = Math.min(MAX_PANEL_W, containerW - 2 * SIDE_PAD);

  useEffect(() => {
    const container = viewerRef.current;
    if (!container) return;
    setContainerW(container.offsetWidth);
    const ro = new ResizeObserver((entries) => setContainerW(entries[0].contentRect.width));
    ro.observe(container);
    return () => ro.disconnect();
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function clamp(value: number, min: number, max: number) {
    return Math.max(min, Math.min(max, value));
  }

  function startDrag(e: React.MouseEvent) {
    e.preventDefault();
    dragging.current = true;
    dragOffset.current = { dx: e.clientX - pos.x, dy: e.clientY - pos.y };
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
  }

  function onMouseMove(e: MouseEvent) {
    if (!dragging.current) return;
    const container = viewerRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const panelH = panelRef.current?.offsetHeight ?? 44;
    const pw = Math.min(MAX_PANEL_W, rect.width - 2 * SIDE_PAD);
    const newX = clamp(e.clientX - dragOffset.current.dx, SIDE_PAD, rect.width - pw - SIDE_PAD);
    const newY = clamp(e.clientY - dragOffset.current.dy, SIDE_PAD, rect.height - panelH - SELECTION_BAR_H - SIDE_PAD);
    setPos({ x: newX, y: newY });
  }

  function onMouseUp() {
    dragging.current = false;
    window.removeEventListener("mousemove", onMouseMove);
    window.removeEventListener("mouseup", onMouseUp);
  }

  useEffect(() => {
    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // When expanding, re-clamp pos every frame while the height animates so the
  // panel slides up to stay within bounds instead of overflowing into borders.
  useEffect(() => {
    if (minimized) return;
    const container = viewerRef.current;
    if (!container) return;
    let raf: number;
    const loop = () => {
      const panelH = panelRef.current?.offsetHeight ?? 44;
      setPos((p) => ({
        x: clamp(p.x, SIDE_PAD, container.offsetWidth - PANEL_W - SIDE_PAD),
        y: clamp(p.y, SIDE_PAD, container.offsetHeight - panelH - SELECTION_BAR_H - SIDE_PAD),
      }));
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    // Stop after the expand animation finishes (250ms covers the 220ms transition)
    const stop = setTimeout(() => cancelAnimationFrame(raf), 260);
    return () => { cancelAnimationFrame(raf); clearTimeout(stop); };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [minimized]);

  const buckets = interaction?.distance_distribution ?? {
    under_2_angstrom: 0,
    two_to_3_angstrom: 0,
    three_to_4_angstrom: 0,
    over_4_angstrom: 0,
  };

  // Per-contact table: all protein-ligand contacts for this specific ligand, sorted by distance
  const ligandContacts = contacts
    .filter((c) => {
      if (c.contact_type !== "protein-ligand") return false;
      const ligIsA = c.chain_a === ligand.chain_id && c.residue_a === ligand.residue_number;
      const ligIsB = c.chain_b === ligand.chain_id && c.residue_b === ligand.residue_number;
      return ligIsA || ligIsB;
    })
    .sort((a, b) => a.distance_angstrom - b.distance_angstrom);

  const CONTACTS_PREVIEW = 5;
  const shownContacts = showAllContacts ? ligandContacts : ligandContacts.slice(0, CONTACTS_PREVIEW);

  const TEXT: React.CSSProperties = { color: "#1A406A" };
  const MONO: React.CSSProperties = { fontFamily: "var(--font-pio-mono)", color: "#1A406A" };

  return (
    <motion.div
      ref={panelRef}
      initial={{ opacity: 0, scale: 0.94, y: 8 }}
      animate={{ opacity: 1, scale: 1, y: 0 }}
      exit={{ opacity: 0, scale: 0.94, y: 8 }}
      transition={{ duration: 0.2, ease: [0.32, 0.72, 0, 1] }}
      style={{
        position: "absolute",
        left: pos.x,
        top: pos.y,
        width: PANEL_W,
        background: "rgba(217,231,242,0.88)",
        backdropFilter: "blur(10px)",
        WebkitBackdropFilter: "blur(10px)",
        borderRadius: 16,
        border: "1px solid rgba(26,64,106,0.2)",
        boxShadow: "0 8px 32px rgba(26,64,106,0.18)",
        overflow: "hidden",
        zIndex: 30,
        userSelect: "none",
      }}
    >
      {/* Header */}
      <div
        onMouseDown={startDrag}
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "10px 12px",
          cursor: "grab",
        }}
      >
        <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.08em", ...TEXT }}>
          {minimized
            ? `LIGAND DETAILS — ${ligand.name} ${ligand.chain_id}:${ligand.residue_number}`
            : "LIGAND DETAILS"}
        </p>
        <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
          {/* Minimize */}
          <button
            type="button"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={() => {
              setMinimized((m) => {
                if (!m) {
                  // expanding to full — re-clamp so bottom edge stays in view
                  const container = viewerRef.current;
                  if (container) {
                    const panelH = PANEL_HEADER_H + PANEL_BODY_H;
                    setPos((p) => ({
                      x: clamp(p.x, SIDE_PAD, container.offsetWidth - PANEL_W - SIDE_PAD),
                      y: clamp(p.y, SIDE_PAD, container.offsetHeight - panelH - SELECTION_BAR_H - SIDE_PAD),
                    }));
                  }
                }
                return !m;
              });
            }}
            style={{
              width: 14, height: 14, borderRadius: "50%",
              background: minimized ? "#4A724C" : "#C09040",
              border: "none", cursor: "pointer",
            }}
            title={minimized ? "Expand" : "Minimize"}
          />
          {/* Close */}
          <button
            type="button"
            onMouseDown={(e) => e.stopPropagation()}
            onClick={onClose}
            style={{
              width: 14, height: 14, borderRadius: "50%",
              background: "#6E2A1C",
              border: "none", cursor: "pointer",
            }}
            title="Close"
          />
        </div>
      </div>

      {/* Body */}
      <AnimatePresence initial={false}>
      {!minimized && (
        <motion.div
          key="panel-body"
          initial={{ height: 0, opacity: 0 }}
          animate={{ height: PANEL_BODY_H, opacity: 1 }}
          exit={{ height: 0, opacity: 0 }}
          transition={{ duration: 0.22, ease: [0.32, 0.72, 0, 1] }}
          style={{ overflow: "clip", paddingTop: 8, paddingBottom: 8, display: "flex", flexDirection: "column" }}
        >
        {/* Structural scrollbar inset: scroll container is nested inside overflow:clip parent with top/bottom padding */}
        <div className="scrollbar-thin-panel" style={{ flex: 1, minHeight: 0, overflowY: "auto", padding: "4px 14px" }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {/* Ligand name heading */}
          <div style={{ borderBottom: "1px solid rgba(26,64,106,0.12)", paddingBottom: 10 }}>
            <p className="text-pio-3xl" style={{ ...MONO, fontWeight: 700, letterSpacing: "-0.01em" }}>
              {ligand.name} {ligand.chain_id}:{ligand.residue_number}
            </p>
          </div>

          {/* Identity section */}
          <div>
            <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.1em", ...TEXT, opacity: 0.5, marginBottom: 5 }}>IDENTITY</p>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 6 }}>
              {[
                ["CHAIN", ligand.chain_id],
                ["RESIDUE", String(ligand.residue_number)],
                ["ATOMS", String(ligand.atom_count)],
              ].map(([label, value]) => (
                <div
                  key={label}
                  style={{ background: "rgba(255,255,255,0.7)", borderRadius: 2, padding: "8px 10px" }}
                >
                  <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.08em", ...TEXT, opacity: 0.65 }}>{label}</p>
                  <p className="text-pio-lg" style={{ ...MONO, fontWeight: 700, marginTop: 2 }}>{value}</p>
                </div>
              ))}
            </div>
          </div>

          {/* Contact count section */}
          <div>
            <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.1em", ...TEXT, opacity: 0.5, marginBottom: 5 }}>CONTACT COUNTS</p>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr 1fr", gap: 6 }}>
              {[
                ["PROTEIN", String(interaction?.protein_contact_count ?? 0)],
                ["WATER", String(interaction?.water_contact_count ?? 0)],
                ["VERY CLOSE", String(interaction?.possible_clash_count ?? 0)],
              ].map(([label, value]) => (
                <div
                  key={label}
                  style={{ background: "rgba(255,255,255,0.7)", borderRadius: 2, padding: "8px 10px" }}
                >
                  <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.08em", ...TEXT, opacity: 0.65 }}>{label}</p>
                  <p className="text-pio-lg" style={{ ...MONO, fontWeight: 700, marginTop: 2 }}>{value}</p>
                </div>
              ))}
            </div>
          </div>

          {/* Closest contact + distance buckets */}
          <div>
          <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.1em", ...TEXT, opacity: 0.5, marginBottom: 5 }}>GEOMETRY</p>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
            {/* Closest */}
            <div style={{ background: "rgba(255,255,255,0.7)", borderRadius: 2, padding: "8px 10px" }}>
              <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.08em", ...TEXT, opacity: 0.65 }}>CLOSEST CONTACT</p>
              {interaction?.closest_contact && interaction.closest_distance_angstrom != null ? (
                <>
                  <p className="text-pio-xl" style={{ ...MONO, fontWeight: 700, marginTop: 2 }}>
                    {interaction.closest_distance_angstrom.toFixed(3)} Å
                  </p>
                  <p className="text-pio-3xs" style={{ ...MONO, opacity: 0.7, marginTop: 2 }}>
                    {interaction.closest_contact.atom_a}–{interaction.closest_contact.atom_b}
                  </p>
                </>
              ) : (
                <p className="text-pio-base" style={{ ...TEXT, marginTop: 2, opacity: 0.6 }}>—</p>
              )}
            </div>
            {/* Distance buckets */}
            <div style={{ background: "rgba(255,255,255,0.7)", borderRadius: 2, padding: "8px 10px" }}>
              <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.08em", ...TEXT, opacity: 0.65 }}>DISTANCE BUCKETS</p>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "2px 6px", marginTop: 4 }}>
                {[
                  ["<2 Å", buckets.under_2_angstrom],
                  ["2–3 Å", buckets.two_to_3_angstrom],
                  ["3–4 Å", buckets.three_to_4_angstrom],
                  [">4 Å", buckets.over_4_angstrom],
                ].map(([label, val]) => (
                  <div key={String(label)} style={{ display: "flex", justifyContent: "space-between" }}>
                    <span className="text-pio-3xs" style={{ ...TEXT, opacity: 0.65 }}>{label}</span>
                    <span className="text-pio-3xs" style={{ ...MONO, fontWeight: 700 }}>{val}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
          </div>

          {/* Contacting residue chips */}
          {interaction?.contacting_residues && interaction.contacting_residues.length > 0 && (
            <div>
              <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.1em", ...TEXT, opacity: 0.5, marginBottom: 5 }}>CONTACTING RESIDUES</p>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                {interaction.contacting_residues.map((r) => (
                  <span
                    key={`${r.chain_id}-${r.residue_name}-${r.residue_number}`}
                    style={{
                      background: "rgba(199,217,236,0.6)",
                      borderRadius: 9,
                      padding: "3px 8px",
                      fontFamily: "var(--font-pio-mono)",

                      fontWeight: 500,
                      color: "#1A406A",
                    }}
                  >
                    {r.chain_id}:{r.residue_name}{r.residue_number} ({r.contact_count})
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Interaction class breakdown */}
          {interaction && (
            (interaction.interaction_class_breakdown && Object.keys(interaction.interaction_class_breakdown).length > 0) ||
            (interaction.water_bridge_count != null && interaction.water_bridge_count > 0)
          ) && (
            <div>
              <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.1em", ...TEXT, opacity: 0.5, marginBottom: 5 }}>INTERACTION TYPES</p>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                {(["h-bond", "salt-bridge", "aromatic", "pi-cation", "hydrophobic", "halogen-bond"] as const).map((cls) => {
                  const count = interaction.interaction_class_breakdown?.[cls];
                  if (!count) return null;
                  const badge = INTERACTION_CLASS_BADGE[cls];
                  if (!badge) return null;
                  return (
                    <span key={cls} className={`pio-badge ${badge.cls}`} style={{ padding: "3px 9px", whiteSpace: "nowrap" }}>
                      {badge.label} <span style={{ opacity: 0.8, fontWeight: 700 }}>{count}</span>
                    </span>
                  );
                })}
                {interaction.water_bridge_count != null && interaction.water_bridge_count > 0 && (
                  <span className="pio-badge pio-badge-warning text-pio-3xs" style={{ padding: "3px 9px", whiteSpace: "nowrap" }}>
                    water bridge <span style={{ opacity: 0.8, fontWeight: 700 }}>{interaction.water_bridge_count}</span>
                  </span>
                )}
              </div>
            </div>
          )}

          {/* Per-contact table */}
          {ligandContacts.length > 0 && (
            <div>
              <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.1em", ...TEXT, opacity: 0.5, marginBottom: 5 }}>
                CONTACTS ({ligandContacts.length})
              </p>
              <div style={{ background: "rgba(255,255,255,0.6)", borderRadius: 6, overflow: "hidden" }}>
                {/* Table header */}
                <div style={{
                  display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr",
                  gap: 6, padding: "5px 8px", borderBottom: "1px solid rgba(26,64,106,0.1)",
                  background: "rgba(199,217,236,0.3)",
                }}>
                  {(["RESIDUE", "ATOMS", "DIST", "TYPE"] as const).map((h) => (
                    <span key={h} style={{
 fontWeight: 700, letterSpacing: "0.08em", ...TEXT, opacity: 0.55,
                      textAlign: "left",
                    }}>{h}</span>
                  ))}
                </div>
                {/* Contact rows */}
                {shownContacts.map((c, i) => {
                  const ligIsA = c.chain_a === ligand.chain_id && c.residue_a === ligand.residue_number;
                  const protChain  = ligIsA ? c.chain_b : c.chain_a;
                  const protResN   = ligIsA ? c.residue_name_b : c.residue_name_a;
                  const protResNum = ligIsA ? c.residue_b : c.residue_a;
                  const protAtom   = ligIsA ? c.atom_b : c.atom_a;
                  const ligAtom    = ligIsA ? c.atom_a : c.atom_b;
                  const cls = c.interaction_class;
                  const badge = cls && cls !== "unclassified" ? INTERACTION_CLASS_BADGE[cls] : null;
                  return (
                    <div
                      key={`${c.chain_a}${c.residue_a}${c.atom_a}-${c.chain_b}${c.residue_b}${c.atom_b}`}
                      style={{
                        display: "grid", gridTemplateColumns: "1fr 1fr 1fr 1fr",
                        alignItems: "center", gap: 6,
                        padding: "5px 8px",
                        borderBottom: i < shownContacts.length - 1 ? "1px solid rgba(26,64,106,0.06)" : "none",
                        background: i % 2 === 1 ? "rgba(199,217,236,0.15)" : "transparent",
                      }}
                    >
                      <span className="text-pio-3xs" style={{ ...MONO, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={`${protChain}:${protResN}${protResNum}`}>
                        {protChain}:{protResN}{protResNum}
                      </span>
                      <span className="text-pio-3xs" style={{ ...MONO, opacity: 0.7, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={`${protAtom}–${ligAtom}`}>
                        {protAtom}–{ligAtom}
                      </span>
                      <span className="text-pio-3xs" style={{ ...MONO, fontWeight: 600, whiteSpace: "nowrap", textAlign: "left" }}>
                        {c.distance_angstrom.toFixed(2)} Å
                      </span>
                      <div style={{ display: "flex", justifyContent: "flex-start" }}>
                        {badge ? (
                          <span className={`pio-badge ${badge.cls}`} style={{ padding: "2px 6px", whiteSpace: "nowrap" }}>
                            {badge.label}
                          </span>
                        ) : (
                          <span className="text-pio-3xs" style={{ ...TEXT, opacity: 0.35 }}>—</span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
              {ligandContacts.length > CONTACTS_PREVIEW && (
                <button
                  type="button"
                  onClick={() => setShowAllContacts((v) => !v)}
                  style={{
                    marginTop: 4, width: "100%", fontWeight: 600,
                    ...TEXT, opacity: 0.6, background: "none", border: "none",
                    cursor: "pointer", textAlign: "center", padding: "3px 0",
                  }}
                >
                  {showAllContacts ? "Show fewer ↑" : `Show all ${ligandContacts.length} contacts ↓`}
                </button>
              )}
            </div>
          )}

          {/* Interaction fingerprint matrix */}
          <LigandFingerprintMatrix contacts={contacts} ligand={ligand} />

          {/* Export buttons */}
          {interaction && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <button
                type="button"
                onClick={() => onExport(interaction)}
                style={{
                  background: "rgba(26,64,106,0.12)",
                  border: "1px solid rgba(26,64,106,0.2)",
                  borderRadius: 8,
                  padding: "8px 12px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 6,

                  fontWeight: 600,
                  ...TEXT,
                  cursor: "pointer",
                }}
              >
                <Download size={13} />
                Export ligand CSV
              </button>
              <button
                type="button"
                onClick={() => {
                  const csv = ligandMedchemReportToCsv(interaction, contacts);
                  downloadCsv(csv, `${ligand.name}-${ligand.chain_id}${ligand.residue_number}-medchem-report.csv`);
                }}
                style={{
                  background: "rgba(26,64,106,0.07)",
                  border: "1px solid rgba(26,64,106,0.15)",
                  borderRadius: 8,
                  padding: "8px 12px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: 6,

                  fontWeight: 600,
                  ...TEXT,
                  cursor: "pointer",
                  opacity: 0.85,
                }}
              >
                <Download size={13} />
                Medchem report CSV
              </button>
            </div>
          )}
        </div>{/* flex column gap-12 */}
        </div>{/* scrollbar-thin-panel scroll container */}
        </motion.div>
      )}
      </AnimatePresence>
    </motion.div>
  );
}

// ─── LigandTable ─────────────────────────────────────────────────────────────

const LIGAND_GRID = "1fr 1fr 1fr 1fr";

function LigandTable({
  ligands,
  selection,
  onSelect,
}: {
  ligands: LigandSummary[];
  selection: ViewerSelection | null;
  onSelect: (ligand: LigandSummary) => void;
}) {
  return (
    <div className="min-w-0">
      <h2 className="text-pio-4xl" style={{ fontWeight: 700, letterSpacing: "-0.015em", color: "var(--pio-ink)" }}>Ligands</h2>
      <p className="text-pio-md" style={{ color: "var(--pio-graphite)", lineHeight: 1.5, marginTop: 4 }}>Non-water hetero residues detected in the structure file.</p>

      {ligands.length ? (
        <>
          <div style={{ display: "grid", gridTemplateColumns: LIGAND_GRID, borderBottom: "1px solid var(--pio-line)", padding: "8px 12px", marginTop: 16 }}>
            {["NAME", "CHAIN", "RESIDUE", "ATOMS"].map((col) => (
              <p key={col} className="text-pio-3xs" style={{ fontWeight: 600, letterSpacing: "0.07em", color: "var(--pio-graphite)" }}>{col}</p>
            ))}
          </div>
          <div style={{ overflow: ligands.length > 6 ? undefined : undefined }}>
            {ligands.map((ligand, i) => {
              const selected =
                selection?.kind === "ligand" &&
                selection.chainId === ligand.chain_id &&
                selection.residueNumber === ligand.residue_number &&
                selection.residueName === ligand.name;
              return (
                <div key={`${ligand.name}-${ligand.chain_id}-${ligand.residue_number}`}>
                  <div
                    role="button"
                    tabIndex={0}
                    aria-pressed={selected}
                    onClick={() => onSelect(ligand)}
                    onKeyDown={(e) => handleSelectableRowKeyDown(e, () => onSelect(ligand))}
                    style={{
                      display: "grid",
                      gridTemplateColumns: LIGAND_GRID,
                      alignItems: "center",
                      padding: "10px 12px",
                      borderRadius: 8,
                      background: selected ? "var(--pio-row-selection-bg)" : undefined,
                      border: `2px solid ${selected ? "var(--pio-highlight)" : "transparent"}`,
                      cursor: "pointer",
                    }}
                    className={selected ? "" : "hover:bg-[var(--pio-paper)]"}
                  >
                    <p className="text-pio-base" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 600, color: "var(--pio-ink)" }}>{ligand.name}</p>
                    <p className="text-pio-lg" style={{ fontWeight: 600, color: "var(--pio-ink)" }}>{ligand.chain_id}</p>
                    <p className="text-pio-base" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 500, color: "var(--pio-ink)" }}>{ligand.residue_number}</p>
                    <p className="text-pio-base" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 500, color: "var(--pio-ink)" }}>{ligand.atom_count}</p>
                  </div>
                  {i < ligands.length - 1 && <div style={{ height: 1, background: "var(--pio-line)", margin: "0 12px" }} />}
                </div>
              );
            })}
          </div>
        </>
      ) : (
        <div style={{ textAlign: "center", paddingTop: 32 }}>
          <ChainNodeIcon size={40} color="var(--pio-line-strong)" />
          <p className="text-pio-md" style={{ color: "var(--pio-graphite)", marginTop: 12 }}>No ligands detected in this structure.</p>
        </div>
      )}
    </div>
  );
}

function contactChipStyle(key: string): React.CSSProperties {
  if (key === "protein-protein" || key === "residue-residue")
    return { background: "rgba(202,224,210,0.7)", color: "#1B3D28" };
  if (key === "protein-ligand")
    return { background: "rgba(199,217,236,0.7)", color: "var(--pio-highlight)" };
  if (key === "protein-water")
    return { background: "rgba(199,217,236,0.5)", color: "var(--pio-highlight)" };
  if (key === "ligand-water")
    return { background: "rgba(199,217,236,0.6)", color: "var(--pio-highlight)" };
  if (key === "inter-chain" || key === "intra-chain")
    return { background: "rgba(230,220,255,0.6)", color: "#3D1A6A" };
  if (key === "very-close-contact")
    return { background: "rgba(255,220,210,0.65)", color: "#6A1A1A" };
  return { background: "rgba(199,217,236,0.6)", color: "var(--pio-highlight)" };
}

const CONTACT_GRID_3 = "1fr 1fr 1fr";
const CONTACT_GRID_4 = "1fr 1fr 1fr 1fr";

function ContactTable({
  contacts,
  totalCount,
  selection,
  onSelect,
}: {
  contacts: ContactRecord[];
  totalCount: number;
  selection: ViewerSelection | null;
  onSelect: (contact: ContactRecord) => void;
}) {
  if (!contacts.length) {
    return (
      <div style={{ textAlign: "center", paddingTop: 32 }}>
        <ChainNodeIcon size={40} color="rgba(17,22,16,0.15)" />
        <p className="text-pio-md" style={{ color: "var(--pio-graphite)", marginTop: 12 }}>No contacts match this filter.</p>
      </div>
    );
  }

  const showConfidence = contacts.some((c) => c.trust_label != null || c.source_residue_confidence != null);
  const grid = showConfidence ? CONTACT_GRID_4 : CONTACT_GRID_3;
  const headers = showConfidence ? ["TYPE", "CATEGORIES", "RESIDUES", "CONFIDENCE"] : ["TYPE", "CATEGORIES", "RESIDUES"];

  return (
    <div style={{ overflowX: "auto", marginTop: 16 }}>
    <div style={{ minWidth: showConfidence ? 440 : 360 }}>
      {/* Header */}
      <div style={{ display: "grid", gridTemplateColumns: grid, columnGap: 8, borderBottom: "1px solid var(--pio-line)", padding: "8px 12px" }}>
        {headers.map((col) => (
          <p key={col} className="text-pio-3xs" style={{ fontWeight: 600, letterSpacing: "0.07em", color: "var(--pio-graphite)", textAlign: col === "RESIDUES" ? "right" : "left", paddingLeft: col === "CONFIDENCE" ? 16 : 0 }}>{col}</p>
        ))}
      </div>
      {/* Rows */}
      {contacts.map((contact, i) => {
        const selected = selection?.kind === "contact" && contactKey(selection.contact) === contactKey(contact);
        const chipBase: React.CSSProperties = { borderRadius: 999, fontWeight: 500, display: "inline-block", whiteSpace: "nowrap" };
        return (
          <div key={contactKey(contact)}>
            <div
              role="button"
              tabIndex={0}
              aria-pressed={selected}
              onClick={() => onSelect(contact)}
              onKeyDown={(e) => handleSelectableRowKeyDown(e, () => onSelect(contact))}
              style={{
                display: "grid",
                gridTemplateColumns: grid,
                columnGap: 8,
                alignItems: "start",
                padding: "11px 12px",
                borderRadius: 8,
                border: `2px solid ${selected ? "var(--pio-highlight)" : "transparent"}`,
                background: selected ? "var(--pio-row-selection-bg)" : undefined,
                cursor: "pointer",
              }}
              className={selected ? "" : "hover:bg-[var(--pio-paper)]"}
            >
              {/* TYPE */}
              <div>
                <span className="text-pio-sm" style={{ ...chipBase, ...contactChipStyle(contact.contact_type), padding: "3px 10px" }}>
                  {contact.contact_type}
                </span>
              </div>
              {/* CATEGORIES */}
              <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                {contact.contact_categories.length ? contact.contact_categories.map((cat) => (
                  <span key={cat} className="text-pio-xs" style={{ ...chipBase, ...contactChipStyle(cat), padding: "3px 8px" }}>{cat}</span>
                )) : <span className="text-pio-sm" style={{ color: "var(--pio-graphite)" }}>—</span>}
                <InteractionClassBadge contact={contact} />
              </div>
              {/* RESIDUES */}
              <div style={{ display: "flex", flexDirection: "column", gap: 2, alignItems: "flex-end" }}>
                <span className="text-pio-sm" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 500, color: "var(--pio-ink)" }}>
                  {contact.chain_a}:{contact.residue_name_a}{contact.residue_a}
                </span>
                <span className="text-pio-sm" style={{ fontFamily: "var(--font-pio-mono)", fontWeight: 500, color: "var(--pio-ink)" }}>
                  {contact.chain_b}:{contact.residue_name_b}{contact.residue_b}
                </span>
              </div>
              {/* CONFIDENCE — only rendered when column is active */}
              {showConfidence && (
                <div style={{ paddingLeft: 16 }}>
                  <ContactConfidenceBadge contact={contact} />
                </div>
              )}
            </div>
            {i < contacts.length - 1 && <div style={{ height: 1, background: "var(--pio-line)" }} />}
          </div>
        );
      })}
      {totalCount > contacts.length ? (
        <p className="text-pio-sm" style={{ borderTop: "1px solid var(--pio-line)", paddingTop: 8, paddingBottom: 4, color: "var(--pio-graphite)", marginTop: 4 }}>
          Showing first {contacts.length} of {totalCount} contacts. CSV export includes all rows.
        </p>
      ) : null}
    </div>
    </div>
  );
}

const TRUST_BADGE_CLASS: Record<string, string> = {
  "high-confidence": "pio-badge-active",
  "inspect-manually": "pio-badge-caution",
  "low-confidence": "pio-badge-warning",
  "possible-clash": "pio-badge-warning",
  "no-confidence-data": "pio-badge-neutral",
};

const TRUST_LABEL_SHORT: Record<string, string> = {
  "high-confidence": "high conf",
  "inspect-manually": "inspect",
  "low-confidence": "low conf",
  "possible-clash": "clash",
  "no-confidence-data": "no data",
};

const COMPACT_BADGE: React.CSSProperties = { padding: "2px 8px", whiteSpace: "nowrap" };

function ContactConfidenceBadge({ contact }: { contact: ContactRecord }) {
  const confidences = [contact.source_residue_confidence, contact.target_residue_confidence].filter(
    (confidence): confidence is ResidueConfidence => Boolean(confidence),
  );

  const plddt_tooltip = confidences.length
    ? confidences.map((c) => `${c.chain_id}:${c.residue_name}${c.residue_number} ${c.plddt.toFixed(1)}`).join(" / ")
    : undefined;

  if (contact.trust_label) {
    const badgeClass = TRUST_BADGE_CLASS[contact.trust_label] ?? "pio-badge-neutral";
    return (
      <span title={plddt_tooltip} className={`pio-badge ${badgeClass}`} style={COMPACT_BADGE}>
        {TRUST_LABEL_SHORT[contact.trust_label] ?? contact.trust_label}
      </span>
    );
  }

  if (!confidences.length) {
    return null;
  }

  if (contact.confidence_warning) {
    return <span title={plddt_tooltip} className="pio-badge pio-badge-warning" style={COMPACT_BADGE}>review</span>;
  }
  return <span title={plddt_tooltip} className="pio-badge pio-badge-active" style={COMPACT_BADGE}>ok</span>;
}

const INTERACTION_CLASS_BADGE: Record<string, { cls: string; label: string }> = {
  "h-bond":       { cls: "pio-badge-predicted", label: "H-bond" },
  "salt-bridge":  { cls: "pio-badge-caution",   label: "salt bridge" },
  "aromatic":     { cls: "pio-badge-metadata",  label: "aromatic" },
  "pi-cation":    { cls: "pio-badge-metadata",  label: "π-cation" },
  "hydrophobic":  { cls: "pio-badge-active",    label: "hydrophobic" },
  "halogen-bond": { cls: "pio-badge-warning",   label: "halogen" },
};

// ─── Interaction Fingerprint Matrix ──────────────────────────────────────────
import {
  FP_CLASSES,
  FP_ABBR,
  FP_DOT_COLOR,
  FP_FULL_LABEL,
  buildFingerprint,
  type FpRow,
} from "@/lib/fingerprint";

function LigandFingerprintMatrix({
  contacts,
  ligand,
}: {
  contacts: ContactRecord[];
  ligand: { chain_id: string; residue_number: string };
}) {
  const TEXT: React.CSSProperties = { color: "#1A406A" };
  const MONO: React.CSSProperties = { fontFamily: "var(--font-pio-mono)", color: "#1A406A" };
  const rows = buildFingerprint(contacts, ligand);
  if (rows.length === 0) return null;

  return (
    <div>
      <p className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.1em", ...TEXT, opacity: 0.5, marginBottom: 5 }}>
        INTERACTION FINGERPRINT
      </p>
      <div style={{ background: "rgba(255,255,255,0.6)", borderRadius: 6, overflow: "hidden" }}>
        {/* Column headers */}
        <div style={{
          display: "grid",
          gridTemplateColumns: "80px repeat(6, 1fr)",
          padding: "4px 8px",
          borderBottom: "1px solid rgba(26,64,106,0.1)",
          background: "rgba(199,217,236,0.25)",
          alignItems: "center",
        }}>
          <span className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.06em", ...TEXT, opacity: 0.45 }}>RESIDUE</span>
          {FP_CLASSES.map((cls) => (
            <div key={cls} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 2 }}>
              <div style={{ width: 7, height: 7, borderRadius: "50%", background: FP_DOT_COLOR[cls], opacity: 0.85 }} />
              <span className="text-pio-3xs" style={{ fontWeight: 700, letterSpacing: "0.04em", ...TEXT, opacity: 0.55 }}>
                {FP_ABBR[cls]}
              </span>
            </div>
          ))}
        </div>
        {/* Residue rows */}
        {rows.map((row, i) => (
          <div
            key={row.key}
            style={{
              display: "grid",
              gridTemplateColumns: "80px repeat(6, 1fr)",
              padding: "3px 8px",
              borderBottom: i < rows.length - 1 ? "1px solid rgba(26,64,106,0.05)" : "none",
              background: i % 2 === 1 ? "rgba(199,217,236,0.10)" : "transparent",
              alignItems: "center",
              minHeight: 22,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 4, overflow: "hidden" }}>
              <span className="text-pio-3xs" style={{ ...MONO, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={row.key}>
                {row.key}
              </span>
              <span className="text-pio-3xs" style={{ ...TEXT, opacity: 0.4, flexShrink: 0 }}>({row.count})</span>
            </div>
            {FP_CLASSES.map((cls) => (
              <div key={cls} style={{ display: "flex", justifyContent: "center", alignItems: "center" }}>
                {row.classes.has(cls) ? (
                  <div style={{ width: 7, height: 7, borderRadius: "50%", background: FP_DOT_COLOR[cls] }} />
                ) : (
                  <div style={{ width: 4, height: 4, borderRadius: "50%", background: "rgba(26,64,106,0.08)" }} />
                )}
              </div>
            ))}
          </div>
        ))}
        {/* Legend footer */}
        <div style={{ padding: "4px 8px 5px", borderTop: "1px solid rgba(26,64,106,0.08)", display: "flex", flexWrap: "wrap", gap: "3px 10px" }}>
          {FP_CLASSES.map((cls) => (
            <span key={cls} className="text-pio-3xs" style={{ display: "flex", alignItems: "center", gap: 3, ...TEXT, opacity: 0.55 }}>
              <div style={{ width: 6, height: 6, borderRadius: "50%", background: FP_DOT_COLOR[cls], flexShrink: 0 }} />
              {FP_FULL_LABEL[cls]}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}

function InteractionClassBadge({ contact }: { contact: ContactRecord }) {
  const cls = contact.interaction_class;
  if (!cls || cls === "unclassified") return null;
  const badge = INTERACTION_CLASS_BADGE[cls];
  if (!badge) return null;
  return (
    <span className={`pio-badge ${badge.cls}`} style={COMPACT_BADGE}>
      {badge.label}
    </span>
  );
}

function handleSelectableRowKeyDown(event: React.KeyboardEvent<HTMLElement>, onSelect: () => void) {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    onSelect();
  }
}

function buildConfidenceLookup(residueConfidences: ResidueConfidence[]) {
  return new Map(
    residueConfidences.map((confidence) => [
      residueConfidenceKey(confidence.chain_id, confidence.residue_number, confidence.residue_name),
      confidence,
    ]),
  );
}

function enrichContactConfidence(contact: ContactRecord, confidenceByResidue: Map<string, ResidueConfidence>): ContactRecord {
  const sourceConfidence = confidenceByResidue.get(
    residueConfidenceKey(contact.chain_a, contact.residue_a, contact.residue_name_a),
  );
  const targetConfidence = confidenceByResidue.get(
    residueConfidenceKey(contact.chain_b, contact.residue_b, contact.residue_name_b),
  );
  const confidenceWarning =
    isLowConfidence(sourceConfidence?.category) || isLowConfidence(targetConfidence?.category);

  return {
    ...contact,
    source_residue_confidence: sourceConfidence ?? null,
    target_residue_confidence: targetConfidence ?? null,
    confidence_warning: confidenceWarning,
  };
}

function residueConfidenceKey(chainId: string, residueNumber: string, residueName: string) {
  return `${chainId}:${residueName}:${residueNumber}`;
}

function isLowConfidence(category: ResidueConfidence["category"] | undefined) {
  return category === "low" || category === "very_low";
}

function contactKey(contact: ContactRecord) {
  return [
    contact.contact_type,
    contact.chain_a,
    contact.residue_a,
    contact.residue_name_a,
    contact.atom_a,
    contact.chain_b,
    contact.residue_b,
    contact.residue_name_b,
    contact.atom_b,
    contact.distance_angstrom.toFixed(3),
  ].join("-");
}
