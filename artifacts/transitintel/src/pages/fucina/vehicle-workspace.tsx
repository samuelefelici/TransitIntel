/**
 * VehicleWorkspace — Interactive vehicle shift workspace with drag & drop
 *
 * Converts VehicleShift[] data into InteractiveGantt's GanttRow/GanttBar format,
 * enabling drag-and-drop of trips between vehicle shifts (turni macchina).
 * Supports saving modified scenarios.
 */
import React, { useState, useMemo, useCallback, useEffect } from "react";
import { motion, AnimatePresence } from "framer-motion";
import {
  Truck, Play, Loader2, Save, CheckCircle2, AlertTriangle,
  BarChart3, Route, Clock, Fuel, ArrowRight, Download,
  Flame, RotateCcw, Info, Undo2, Redo2, History, Home, Wind, RefreshCw,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { toast } from "sonner";
import { useLocation } from "wouter";
import { Printer, FolderOpen, FileText } from "lucide-react";
import InteractiveGantt, {
  type GanttBar, type GanttRow, type GanttChange, type GanttSuggestion,
} from "@/components/InteractiveGantt";
import type {
  VehicleShift, ShiftTripEntry, VehicleType, ServiceCategory,
  ServiceProgramResult,
} from "@/pages/optimizer-route/types";
import {
  VEHICLE_LABELS, VEHICLE_SHORT, VEHICLE_COLORS,
  CATEGORY_COLORS, ROUTE_PALETTE,
} from "@/pages/optimizer-route/constants";
import { getApiBase } from "@/lib/api";
import {
  getProject as getSchedulingProject, listProjectVehicleScenariosConQuadro, syncProjectFromPs,
  type QuadroStato, type QuadroProgetto,
} from "@/lib/scheduling-projects-api";
import IntermodalAdvisor from "./IntermodalAdvisor";
import { SaveScenarioDialog, LoadScenarioDialog } from "./ScenarioDialogs";
import { exportScenarioToPrint } from "./VehicleShiftsPrintExport";
import DeadheadEditorDialog, { type DeadheadChange } from "./DeadheadEditorDialog";
import { AddVehicleShiftDialog, createEmptyVehicleShift, nextVehicleId } from "./AddVehicleShiftDialog";
import { ReportOptionsDialog, lineeDelPiano, type TurnoGuidaDaScegliere } from "./ReportOptionsDialog";
import { useDeadheadOperations } from "./useDeadheadOperations";
import { InlineDeadheadPopover } from "./InlineDeadheadPopover";
import WorkWindowPanel, { type WorkShiftView } from "@/components/WorkWindowPanel";
import { calculateDeadhead } from "./deadhead-calculator";
import type { DeadheadMatrix } from "@/pages/fucina/steps/DeadheadStep";
import { SeScrive } from "@/hooks/use-sola-lettura";

/* ═══════════════════════════════════════════════════════════════
 *  Conversion helpers — VehicleShift[] → GanttRow[] + GanttBar[]
 * ═══════════════════════════════════════════════════════════════ */

function shiftsToRows(shifts: VehicleShift[], customLabels: Record<string, string> = {}): GanttRow[] {
  return shifts.map(s => {
    // Residenza di servizio (deposito) assegnata dal backend: dot + nome nel sublabel.
    const resColor = (s as any).residenzaColor as string | undefined;
    const resName = (s as any).residenzaName as string | undefined;
    return {
      id: s.vehicleId,
      label: customLabels[s.vehicleId] ?? s.vehicleId,
      sublabel: resName
        ? `${VEHICLE_SHORT[s.vehicleType] || s.vehicleType} · ${resName}`
        : (VEHICLE_SHORT[s.vehicleType] || s.vehicleType),
      dotColor: resColor || CATEGORY_COLORS[s.category] || "#6b7280",
      locked: !!s.locked,
    };
  });
}

function shiftsToBars(
  shifts: VehicleShift[],
  routeColorMap: Map<string, string>,
  depotOverrides: Record<string, { pullOutMin?: number; pullInMin?: number }> = {},
): GanttBar[] {
  const bars: GanttBar[] = [];

  for (const shift of shifts) {
    const ovr = depotOverrides[shift.vehicleId] ?? {};
    const pullOutMin = ovr.pullOutMin ?? 10;
    const pullInMin = ovr.pullInMin ?? 10;

    // ── Sintetica: uscita deposito (pull-out) prima della prima corsa ──
    const firstTrip = shift.trips.find(t => t.type === "trip");
    if (firstTrip && pullOutMin > 0) {
      const pullStart = Math.max(0, firstTrip.departureMin - pullOutMin);
      bars.push({
        id: `${shift.vehicleId}_pullout`,
        rowId: shift.vehicleId,
        startMin: pullStart,
        endMin: firstTrip.departureMin,
        label: `🏁 ${pullOutMin}′`,
        color: "#16a34a",
        style: "depot",
        tooltip: ["Uscita dal deposito", `${pullOutMin}′`, `Verso ${firstTrip.firstStopName || "—"}`],
        locked: true,
        meta: { type: "pullout", vehicleType: shift.vehicleType, category: shift.category },
      });
    }

    for (const entry of shift.trips) {
      const id = entry.type === "trip"
        ? entry.tripId
        : `${shift.vehicleId}_${entry.type}_${entry.departureMin}`;

      let style: GanttBar["style"] = "solid";
      let color = routeColorMap.get(entry.routeId) || "#6b7280";
      let locked = false;

      if (entry.type === "deadhead") {
        style = "striped";
        color = "rgba(251,191,36,0.28)";
        locked = true;
      } else if (entry.type === "depot") {
        style = "depot";
        color = "#f59e0b"; // ambra — rientro intermedio in deposito ben visibile
        locked = true;
      }
      // Il lucchetto: in un turno bloccato non si trascina niente, corse comprese.
      if (shift.locked) locked = true;

      const tooltip: string[] = [];
      if (shift.locked) tooltip.push("🔒 Turno bloccato: il solver lo mantiene com'è");
      if (entry.type === "trip" && (entry as any).variantCode) {
        tooltip.push(`Percorso ${(entry as any).variantCode}`);
      }
      if (entry.type === "trip") {
        tooltip.push(`${entry.routeName} → ${entry.headsign || "?"}`);
        tooltip.push(`${entry.departureTime?.slice(0, 5)} → ${entry.arrivalTime?.slice(0, 5)}`);
        if (entry.firstStopName) tooltip.push(`Da: ${entry.firstStopName}`);
        if (entry.lastStopName) tooltip.push(`A: ${entry.lastStopName}`);
        if (entry.stopCount) tooltip.push(`${entry.stopCount} fermate`);
        if (entry.downsized) tooltip.push(`⚠ Mezzo ridotto (richiesto: ${VEHICLE_LABELS[entry.originalVehicle!]})`);
        if ((entry as any).onDemand) tooltip.push("📞 CORSA A CHIAMATA (su prenotazione)");
      } else if (entry.type === "deadhead") {
        const dhLabel = (entry as any).depotLeg === "out" ? "Uscita deposito"
          : (entry as any).depotLeg === "in" ? "Rientro deposito" : "Vuoto";
        tooltip.push(`${dhLabel} ${entry.deadheadKm ?? 0} km`);
        if (entry.firstStopName) tooltip.push(`Da: ${entry.firstStopName}`);
        if (entry.lastStopName) tooltip.push(`A: ${entry.lastStopName}`);
      } else {
        const dur = entry.arrivalMin - entry.departureMin;
        tooltip.push(`🏠 Rientro in deposito (fermo ${dur} min)`);
        if (entry.firstStopName && entry.lastStopName) {
          tooltip.push(`Da: ${entry.firstStopName}`);
          tooltip.push(`A: ${entry.lastStopName} (via deposito)`);
        }
      }

      bars.push({
        id,
        rowId: shift.vehicleId,
        startMin: entry.departureMin,
        endMin: entry.arrivalMin,
        label: entry.type === "trip"
          ? `${(entry as any).onDemand ? "📞 " : ""}${entry.routeName}`
          : entry.type === "deadhead"
            ? `↝ ${(entry.deadheadKm ?? 0).toFixed(1)}km · ${Math.max(0, entry.arrivalMin - entry.departureMin)}′`
            : `🏠 Sosta dep. · ${Math.max(0, entry.arrivalMin - entry.departureMin)}′`,
        color,
        style,
        tooltip,
        locked,
        meta: {
          tripId: entry.tripId,
          routeId: entry.routeId,
          type: entry.type,
          vehicleType: shift.vehicleType,
          category: shift.category,
          fromStop: entry.firstStopName ?? "",
          toStop: entry.lastStopName ?? "",
        },
      });
    }

    // ── Sintetica: rientro finale al deposito (pull-in) ──
    const lastTripRev = [...shift.trips].reverse().find(t => t.type === "trip");
    if (lastTripRev && pullInMin > 0) {
      bars.push({
        id: `${shift.vehicleId}_pullin`,
        rowId: shift.vehicleId,
        startMin: lastTripRev.arrivalMin,
        endMin: lastTripRev.arrivalMin + pullInMin,
        label: `🏠 ${pullInMin}′`,
        color: "#0891b2",
        style: "depot",
        tooltip: ["Rientro finale in deposito", `${pullInMin}′`, `Da ${lastTripRev.lastStopName || "—"}`],
        locked: true,
        meta: { type: "pullin", vehicleType: shift.vehicleType, category: shift.category },
      });
    }
  }
  return bars;
}

function buildRouteColorMap(shifts: VehicleShift[]): Map<string, string> {
  const routeIds = new Set<string>();
  for (const s of shifts) {
    for (const t of s.trips) {
      if (t.routeId) routeIds.add(t.routeId);
    }
  }
  const map = new Map<string, string>();
  let i = 0;
  for (const rid of routeIds) {
    map.set(rid, ROUTE_PALETTE[i % ROUTE_PALETTE.length]);
    i++;
  }
  return map;
}

/* ═══════════════════════════════════════════════════════════════
 *  Summary stat card
 * ═══════════════════════════════════════════════════════════════ */

function StatCard({ icon, label, value, sub, color }: {
  icon: React.ReactNode; label: string; value: string; sub?: string; color?: string;
}) {
  return (
    <div className="bg-muted/30 rounded-lg px-2.5 py-1.5 border border-border/30 min-w-[88px] flex items-center gap-2">
      <div className="flex items-center gap-1 text-[9px] text-muted-foreground">{icon} {label}</div>
      <div className="text-sm font-bold font-mono leading-none" style={color ? { color } : undefined}>{value}</div>
      {sub && <div className="text-[8px] text-muted-foreground">{sub}</div>}
    </div>
  );
}

/* ═══════════════════════════════════════════════════════════════
 *  Modification tracker + History (undo/redo)
 * ═══════════════════════════════════════════════════════════════ */

interface TripReassignment {
  tripId: string;
  fromVehicle: string;
  toVehicle: string;
  oldStartMin: number;
  newStartMin: number;
  oldEndMin: number;
  newEndMin: number;
}

type ActionKind =
  | "drag"
  | "rename"
  | "load"
  | "reoptimize"
  | "revert_baseline"
  | "reset"
  | "undo"
  | "redo"
  | "deadhead"
  | "lock";

interface ActionEntry {
  id: number;                 // monotonic id
  kind: ActionKind;
  timestamp: number;          // Date.now()
  description: string;        // human-readable
  detail?: string;            // optional extra
}

interface HistoryFrame {
  result: ServiceProgramResult;       // snapshot completo
  customLabels: Record<string, string>;
  action: ActionEntry;                // azione che ha generato questo frame
}

const cloneResult = (r: ServiceProgramResult): ServiceProgramResult =>
  // structuredClone è disponibile in tutti i browser moderni e Node 17+
  typeof structuredClone === "function"
    ? structuredClone(r)
    : (JSON.parse(JSON.stringify(r)) as ServiceProgramResult);

/** Stima km/min di un deadhead da coordinate (haversine + circuity 1.3 + 5min buffer). */
function estimateDeadhead(
  lat1?: number, lon1?: number, lat2?: number, lon2?: number,
  category: ServiceCategory = "urbano",
): { km: number; min: number } {
  if (lat1 == null || lon1 == null || lat2 == null || lon2 == null) {
    return { km: 0, min: 0 };
  }
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  const straight = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const km = straight * 1.3;
  const speed = category === "extraurbano" ? 40 : 20;
  const min = Math.ceil((km / speed) * 60) + 5;
  return { km: Math.round(km * 10) / 10, min };
}

/* Gerarchia taglie per il controllo tipologia mezzo: un mezzo più piccolo del
 * richiesto = capienza insufficiente; pollicino e filobus sono vincoli di
 * infrastruttura (transitabilità centro storico / rete filoviaria). */
const VEHICLE_SIZE: Record<string, number> = { pollicino: 0, "10m": 1, "12m": 2, filobus: 2, autosnodato: 3 };

/** Ricalcola i totali di un singolo turno macchina dopo modifiche. */
function recomputeShift(s: VehicleShift): VehicleShift {
  const trips = s.trips;
  const tripEntries = trips.filter(t => t.type === "trip");
  const dhEntries = trips.filter(t => t.type === "deadhead");
  const depotEntries = trips.filter(t => t.type === "depot");
  const totalServiceMin = tripEntries.reduce(
    (a, t) => a + Math.max(0, t.arrivalMin - t.departureMin), 0,
  );
  // i rientri in deposito portano i km e i minuti di andata e nuova uscita
  // (dal salvataggio di fine novembre 2026): contano nel vuoto come per il motore
  const totalDeadheadMin = dhEntries.reduce(
    (a, t) => a + (t.deadheadMin ?? Math.max(0, t.arrivalMin - t.departureMin)), 0,
  ) + depotEntries.reduce((x, t) => x + (t.deadheadMin ?? 0), 0);
  const totalDeadheadKm = [...dhEntries, ...depotEntries].reduce((a, t) => a + (t.deadheadKm ?? 0), 0);
  const startMin = trips.length ? trips[0].departureMin : s.startMin;
  const endMin = trips.length ? trips[trips.length - 1].arrivalMin : s.endMin;
  return {
    ...s,
    startMin,
    endMin,
    totalServiceMin,
    totalDeadheadMin,
    totalDeadheadKm,
    depotReturns: depotEntries.length,
    tripCount: tripEntries.length,
    shiftDuration: Math.max(0, endMin - startMin),
  };
}

/** Ricalcola summary aggregato a partire dai shifts. */
function recomputeSummary(result: ServiceProgramResult): ServiceProgramResult {
  const shifts = result.shifts;
  const totalServiceMin = shifts.reduce((a, s) => a + s.totalServiceMin, 0);
  const totalDeadheadMin = shifts.reduce((a, s) => a + s.totalDeadheadMin, 0);
  const totalDeadheadKm = shifts.reduce((a, s) => a + s.totalDeadheadKm, 0);
  const totalTrips = shifts.reduce((a, s) => a + s.tripCount, 0);
  const byType: Record<string, number> = {};
  for (const s of shifts) byType[s.vehicleType] = (byType[s.vehicleType] ?? 0) + 1;
  return {
    ...result,
    summary: result.summary ? {
      ...result.summary,
      totalVehicles: shifts.length,
      totalTrips,
      totalServiceHours: totalServiceMin / 60,
      totalDeadheadHours: totalDeadheadMin / 60,
      totalDeadheadKm,
      byType,
      efficiency: totalServiceMin + totalDeadheadMin > 0
        ? totalServiceMin / (totalServiceMin + totalDeadheadMin) : 0,
    } : result.summary,
  };
}

/** Rimuove i turni macchina senza alcuna corsa di servizio. Restituisce
 * il risultato pulito + il numero di turni eliminati. */
function pruneEmptyShifts(result: ServiceProgramResult): { result: ServiceProgramResult; removed: number } {
  const before = result.shifts.length;
  const kept = result.shifts.filter(s => s.trips.some(t => t.type === "trip"));
  if (kept.length === before) return { result, removed: 0 };
  const next = recomputeSummary({ ...result, shifts: kept });
  return { result: next, removed: before - kept.length };
}

/** Per ogni turno, inserisce un trasferimento a vuoto tra due corse consecutive
 * se sono in capolinea diversi e il gap non è già coperto da deadhead/depot.
 * Inserisce anche un rientro deposito alla fine se manca. */
function regenerateMissingDeadheads(result: ServiceProgramResult): { result: ServiceProgramResult; added: number } {
  let added = 0;
  const newShifts = result.shifts.map(shift => {
    if (shift.trips.length === 0) return shift;
    const trips = [...shift.trips];
    const inserted: ShiftTripEntry[] = [];

    for (let i = 0; i < trips.length; i++) {
      inserted.push(trips[i]);
      const a = trips[i];
      const b = trips[i + 1];
      if (!b) continue;
      // Solo tra due corse di servizio
      if (a.type !== "trip" || b.type !== "trip") continue;
      const gap = b.departureMin - a.arrivalMin;
      if (gap <= 0) continue;
      // Se i due capolinea coincidono → nessun deadhead necessario
      const sameStop = a.lastStopName && b.firstStopName
        && a.lastStopName.trim().toUpperCase() === b.firstStopName.trim().toUpperCase();
      if (sameStop) continue;
      // Stima conservativa: deadhead pari a min(gap, 15 min) se non abbiamo coordinate.
      // L'utente può raffinare km e durata dal dialog.
      const dhMin = Math.min(15, gap);
      const estKm = Math.round((dhMin / 60) * 20 * 1.3 * 10) / 10; // ~20 km/h × tempo
      const dhStart = a.arrivalMin;
      const dhEnd = a.arrivalMin + dhMin;
      const minToTime = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}:00`;
      const newEntry: ShiftTripEntry = {
        type: "deadhead",
        tripId: `dh_auto_${shift.vehicleId}_${dhStart}`,
        routeId: b.routeId,
        routeName: "Trasferimento a vuoto",
        headsign: null,
        departureTime: minToTime(dhStart),
        arrivalTime: minToTime(dhEnd),
        departureMin: dhStart,
        arrivalMin: dhEnd,
        deadheadKm: estKm,
        deadheadMin: dhMin,
        firstStopName: a.lastStopName,
        lastStopName: b.firstStopName,
        durationMin: dhMin,
      } as ShiftTripEntry;
      inserted.push(newEntry);
      added++;
    }
    return recomputeShift({ ...shift, trips: inserted });
  });
  if (added === 0) return { result, added: 0 };
  return { result: recomputeSummary({ ...result, shifts: newShifts }), added };
}

/* ═══════════════════════════════════════════════════════════════
 *  Diff helpers — confronto turni v1 (baseline) vs v2 (post-intermodale)
 * ═══════════════════════════════════════════════════════════════ */

interface ScheduleDiff {
  vehiclesBefore: number;
  vehiclesAfter: number;
  serviceHoursBefore: number;
  serviceHoursAfter: number;
  deadheadKmBefore: number;
  deadheadKmAfter: number;
  efficiencyBefore: number;
  efficiencyAfter: number;
  costBefore: number;
  costAfter: number;
  tripsTimeShifted: number;
  tripsReassigned: number;
  examples: Array<{ tripId: string; routeName: string; oldVehicle: string; newVehicle: string; oldDep: string; newDep: string; deltaMin: number }>;
}

function buildScheduleDiff(before: ServiceProgramResult, after: ServiceProgramResult): ScheduleDiff {
  const beforeMap = new Map<string, { vehicleId: string; departureMin: number; departureTime: string; routeName: string }>();
  for (const sh of before.shifts) {
    for (const t of sh.trips) {
      if (t.type !== "trip") continue;
      beforeMap.set(t.tripId, { vehicleId: sh.vehicleId, departureMin: t.departureMin, departureTime: t.departureTime || "", routeName: t.routeName });
    }
  }
  let timeShifted = 0;
  let reassigned = 0;
  const examples: ScheduleDiff["examples"] = [];
  for (const sh of after.shifts) {
    for (const t of sh.trips) {
      if (t.type !== "trip") continue;
      const prev = beforeMap.get(t.tripId);
      if (!prev) continue;
      const delta = t.departureMin - prev.departureMin;
      const moved = sh.vehicleId !== prev.vehicleId;
      if (delta !== 0) timeShifted++;
      if (moved) reassigned++;
      if ((delta !== 0 || moved) && examples.length < 12) {
        examples.push({
          tripId: t.tripId,
          routeName: t.routeName,
          oldVehicle: prev.vehicleId,
          newVehicle: sh.vehicleId,
          oldDep: prev.departureTime.slice(0, 5),
          newDep: (t.departureTime || "").slice(0, 5),
          deltaMin: delta,
        });
      }
    }
  }
  return {
    vehiclesBefore: before.shifts.length,
    vehiclesAfter: after.shifts.length,
    serviceHoursBefore: before.summary?.totalServiceHours ?? 0,
    serviceHoursAfter: after.summary?.totalServiceHours ?? 0,
    deadheadKmBefore: before.summary?.totalDeadheadKm ?? 0,
    deadheadKmAfter: after.summary?.totalDeadheadKm ?? 0,
    efficiencyBefore: before.summary?.efficiency ?? 0,
    efficiencyAfter: after.summary?.efficiency ?? 0,
    costBefore: before.costs?.totalDailyCost ?? 0,
    costAfter: after.costs?.totalDailyCost ?? 0,
    tripsTimeShifted: timeShifted,
    tripsReassigned: reassigned,
    examples,
  };
}

/** Calcola il delta orario (min) tra `before` e `after` per ciascun tripId. */
function computeTripTimeOverrides(
  before: VehicleShift[],
  after: VehicleShift[],
): Record<string, { departureMin: number; arrivalMin: number; departureTime: string; arrivalTime: string }> {
  const out: Record<string, { departureMin: number; arrivalMin: number; departureTime: string; arrivalTime: string }> = {};
  const beforeIdx = new Map<string, ShiftTripEntry>();
  for (const sh of before) for (const t of sh.trips) if (t.type === "trip") beforeIdx.set(t.tripId, t);
  for (const sh of after) for (const t of sh.trips) {
    if (t.type !== "trip") continue;
    const prev = beforeIdx.get(t.tripId);
    if (!prev) continue;
    if (prev.departureMin !== t.departureMin || prev.arrivalMin !== t.arrivalMin) {
      out[t.tripId] = {
        departureMin: t.departureMin,
        arrivalMin: t.arrivalMin,
        departureTime: t.departureTime || "",
        arrivalTime: t.arrivalTime || "",
      };
    }
  }
  return out;
}

/** Ricostruisce i parametri minimi della richiesta CP-SAT a partire dal risultato attuale. */
function rebuildOptimizeRequest(result: ServiceProgramResult): {
  date: string;
  routes: { routeId: string; vehicleType: VehicleType; forced?: boolean }[];
} {
  const routesMap = new Map<string, VehicleType>();
  for (const sh of result.shifts) {
    for (const t of sh.trips) {
      if (t.type !== "trip") continue;
      if (!routesMap.has(t.routeId)) routesMap.set(t.routeId, sh.vehicleType);
    }
  }
  return {
    date: result.summary?.date || new Date().toISOString().slice(0, 10).replace(/-/g, ""),
    routes: Array.from(routesMap.entries()).map(([routeId, vehicleType]) => ({ routeId, vehicleType })),
  };
}

/* ═══════════════════════════════════════════════════════════════
 *  Main component
 * ═══════════════════════════════════════════════════════════════ */

export default function VehicleWorkspace({
  initialResult,
  deadheadMatrix,
  initialSavedId,
  initialName,
  onResultChange,
}: {
  initialResult?: ServiceProgramResult;
  deadheadMatrix?: DeadheadMatrix | null;
  /** scenario già salvato da cui è stato aperto il workspace: abilita "💾 Salva" */
  initialSavedId?: number | string | null;
  initialName?: string;
  /** Notifica il parent a ogni cambio dello stato EDITATO (drag, rimpacchetta,
   *  area di lavoro): così "Salva nel progetto" del wizard persiste le
   *  modifiche reali e non il risultato grezzo dell'ottimizzatore. */
  onResultChange?: (result: ServiceProgramResult) => void;
}) {
  // ── Routing: ricaviamo il projectId dalla URL per tornare alla home progetto
  //    dopo il salvataggio dello scenario. Pattern coperti:
  //      /fucina/:projectId/vehicles[/...]  → home = /fucina/:projectId
  //      /fucina/:projectId/...             → home = /fucina/:projectId
  //    Se non siamo dentro un progetto (es. flusso senza projectId) restiamo sulla pagina.
  const [currentLocation, navigate] = useLocation();
  const projectIdFromUrl = useMemo(() => {
    const m = currentLocation.match(/\/fucina\/([^/?#]+)/);
    return m?.[1] ?? null;
  }, [currentLocation]);

  // PS project collegato (se esiste): caricato in lazy per passarlo al CP-SAT
  // nelle ri-ottimizzazioni, cosi i cluster PS logici diventano transfer 0.
  // Insieme, il feed del progetto: «Ri-ottimizza» lo passa al solver, che
  // altrimenti prende l'ultimo feed dell'utente — di solito questo, ma non
  // per forza (un altro progetto sincronizzato dopo lo scavalcherebbe).
  const [psProjectId, setPsProjectId] = useState<string | null>(null);
  const [projectFeedId, setProjectFeedId] = useState<string | null>(null);
  useEffect(() => {
    if (!projectIdFromUrl) { setPsProjectId(null); setProjectFeedId(null); return; }
    let cancelled = false;
    (async () => {
      try {
        const proj = await getSchedulingProject(projectIdFromUrl);
        if (cancelled) return;
        setPsProjectId(proj?.planningStudioProjectId ? String(proj.planningStudioProjectId) : null);
        setProjectFeedId(proj?.feedId ? String(proj.feedId) : null);
      } catch { /* ignore */ }
    })();
    return () => { cancelled = true; };
  }, [projectIdFromUrl]);

  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<ServiceProgramResult | null>(initialResult ?? null);
  const [error, setError] = useState<string | null>(null);
  const [modifications, setModifications] = useState<TripReassignment[]>([]);
  const [scenarioName, setScenarioName] = useState(initialName ?? "");
  const [savedId, setSavedId] = useState<number | string | null>(initialSavedId ?? null);
  // Il ciclo chiuso: questi turni sono stati calcolati prima dell'ultima
  // modifica al quadro orario? Lo dice il server (registro attività di
  // Planning); qui si mostra e si offre il rimedio. Si rilegge a ogni
  // salvataggio: lo scenario nuovo nasce allineato.
  const [quadro, setQuadro] = useState<QuadroStato | null>(null);
  const [quadroProgetto, setQuadroProgetto] = useState<QuadroProgetto | null>(null);
  const [riallineo, setRiallineo] = useState(false);
  useEffect(() => {
    if (!projectIdFromUrl || !savedId) { setQuadro(null); setQuadroProgetto(null); return; }
    let cancelled = false;
    (async () => {
      try {
        const r = await listProjectVehicleScenariosConQuadro(projectIdFromUrl);
        if (cancelled) return;
        setQuadroProgetto(r.quadro ?? null);
        setQuadro(r.vehicleScenarios.find(s => String(s.id) === String(savedId))?.quadro ?? null);
      } catch { /* senza segnale: nessun avviso */ }
    })();
    return () => { cancelled = true; };
  }, [projectIdFromUrl, savedId]);
  const [reportBusy, setReportBusy] = useState(false);
  // Prima di generare si chiede che cosa metterci dentro: il capitolo delle
  // coincidenze con tutte le linee insieme non si legge.
  const [reportDialogOpen, setReportDialogOpen] = useState(false);
  // I turni guida salvati su questi turni macchina: la relazione ne racconta
  // uno, e si sceglie quale (prima prendeva in silenzio l'ultimo).
  const [turniGuidaRelazione, setTurniGuidaRelazione] = useState<TurnoGuidaDaScegliere[] | null>(null);
  useEffect(() => {
    if (!reportDialogOpen || !savedId) return;
    let annullato = false;
    setTurniGuidaRelazione(null);
    fetch(`${getApiBase()}/api/driver-shifts/${savedId}/scenarios`)
      .then(r => (r.ok ? r.json() : []))
      .then(d => { if (!annullato) setTurniGuidaRelazione(Array.isArray(d) ? d.map((x: any) => ({ id: String(x.id), name: String(x.name ?? "Turni guida"), createdAt: x.createdAt ?? null })) : []); })
      .catch(() => { if (!annullato) setTurniGuidaRelazione([]); });
    return () => { annullato = true; };
  }, [reportDialogOpen, savedId]);
  const generateProcessReport = useCallback(async (opts: { coincidenzeLinee: string[]; dssId?: string | null }) => {
    if (!savedId) return;
    setReportBusy(true);
    try {
      const resp = await fetch(`${getApiBase()}/api/service-program/scenarios/${savedId}/report`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ coincidenzeLinee: opts.coincidenzeLinee, ...(opts.dssId ? { dssId: opts.dssId } : {}) }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data?.error || `HTTP ${resp.status}`);
      toast.success("Relazione generata", { description: `${data.summary?.duties ?? "?"} turni guida · ${data.summary?.vehicles ?? "?"} vetture` });
      window.open(data.path, "_blank");
    } catch (e: any) {
      toast.error("Relazione non generata", { description: e?.message });
    } finally {
      setReportBusy(false);
      setReportDialogOpen(false);
    }
  }, [savedId]);
  // Modifiche non ancora salvate: sostituisce il vecchio "azzera savedId a ogni
  // edit" (che faceva sparire il tasto Sovrascrivi). savedId resta stabile →
  // il tasto Salva resta raggiungibile; dirty indica solo se c'è da salvare.
  const [dirty, setDirty] = useState(false);
  const [customLabels, setCustomLabels] = useState<Record<string, string>>({});
  const [saveDialogOpen, setSaveDialogOpen] = useState(false);
  const [loadDialogOpen, setLoadDialogOpen] = useState(false);
  const [deadheadDialogOpen, setDeadheadDialogOpen] = useState(false);
  // ── Aggiungi turno macchina manuale (#NEW) ──
  const [showAddVehicleDialog, setShowAddVehicleDialog] = useState(false);
  // Focus iniziale del dialog (impostato da un click sul Gantt su una bar locked)
  const [deadheadDialogFocus, setDeadheadDialogFocus] = useState<{
    vehicleId: string;
    entryDepartureMin?: number;
    entryType?: "deadhead" | "depot" | "pullout" | "pullin" | "trip";
  } | null>(null);
  const [selectedBarId, setSelectedBarId] = useState<string | null>(null);
  const [tripContextMenu, setTripContextMenu] = useState<{
    open: boolean;
    anchor: { x: number; y: number; side?: "left" | "right" } | null;
    tripBar: GanttBar | null;
  }>({ open: false, anchor: null, tripBar: null });
  const [inlineDeadhead, setInlineDeadhead] = useState<{
    open: boolean;
    anchor: { x: number; y: number } | null;
    vehicleId: string;
    insertType: "deadhead" | "depot";
    mode: "before" | "after";
    tripId: string;
    gapMin: number;
    defaultFromStop: string;
    defaultToStop: string;
    insertStartMin: number;
  } | null>(null);
  const [overwriteSaving, setOverwriteSaving] = useState(false);

  // ── Override durate movimenti deposito sintetici (pull-out / pull-in) ──
  // Le barre 🏁 (uscita) e 🏠 (rientro) sono sintetiche e di default 10 min.
  // L'utente può modificarne la durata o eliminarle (durata=0 → barra nascosta).
  // Mappa: vehicleId → { pullOutMin, pullInMin }
  const [depotMovementOverrides, setDepotMovementOverrides] = useState<
    Record<string, { pullOutMin?: number; pullInMin?: number }>
  >({});

  // ── History / Undo system ──
  const [originalResult, setOriginalResult] = useState<ServiceProgramResult | null>(
    initialResult ? cloneResult(initialResult) : null
  );
  const [history, setHistory] = useState<HistoryFrame[]>([]);
  const [historyIndex, setHistoryIndex] = useState<number>(-1);
  const [actionLog, setActionLog] = useState<ActionEntry[]>([]);
  const [historyPanelOpen, setHistoryPanelOpen] = useState(false);

  /* ── Finestra di lavoro: turni a colonna, spacchetta/rimpacchetta ── */
  const [wwOpen, setWwOpen] = useState(false);
  const [wwShiftIds, setWwShiftIds] = useState<string[]>([]);
  /* Turni CHIUSI nell'area (appena rimpacchettati): card compatta finché
   * l'operatore non li consegna al gantt trascinandoli sulla sidebar. */
  const [wwClosedIds, setWwClosedIds] = useState<string[]>([]);
  const [wwUnpacked, setWwUnpacked] = useState<Set<string>>(new Set());
  const [wwSelected, setWwSelected] = useState<Set<string>>(new Set());
  /** pool corse sciolte: locali (= scoperte di QUESTO scenario) + importate da
   *  altre UDP (restano scoperte alla fonte finché non vengono rimpacchettate) */
  const [wwPool, setWwPool] = useState<Array<{ entry: ShiftTripEntry; importedFrom?: string; udpName?: string }>>([]);
  const [wwImportBusy, setWwImportBusy] = useState(false);
  /* "Dove la metto?" (TM): turni che accettano la corsa scoperta senza conflitti */
  const [wwSuggest, setWwSuggest] = useState<{ tripId: string; results: Array<{ shiftId: string; type: string; note: string | null }> } | null>(null);
  /* Verifica puntuale del turno macchina: checklist tipologia mezzo + vincoli */
  const [wwVerify, setWwVerify] = useState<{ shiftId: string; type: string; checks: Array<{ ok: boolean; label: string }>; violations: string[] } | null>(null);
  const actionIdRef = React.useRef(0);
  // FIX-REFRESH: tengo l'indice corrente in un ref per evitare race condition
  // tra setResult/setHistory/setHistoryIndex (più drag in rapida sequenza).
  const historyIndexRef = React.useRef<number>(-1);
  React.useEffect(() => { historyIndexRef.current = historyIndex; }, [historyIndex]);
  const customLabelsRef = React.useRef<Record<string, string>>({});
  React.useEffect(() => { customLabelsRef.current = customLabels; }, [customLabels]);

  // Inizializza la baseline quando arriva un result e non c'è una storia
  useEffect(() => {
    if (initialResult && !originalResult) {
      setOriginalResult(cloneResult(initialResult));
    }
  }, [initialResult, originalResult]);

  // Propaga lo stato EDITATO al parent (WorkspaceStep): il "Salva nel progetto"
  // del wizard deve persistere QUESTO, non la prop iniziale grezza.
  useEffect(() => {
    if (result) onResultChange?.(result);
  }, [result, onResultChange]);

  /** Spinge un nuovo frame nella history (tronca i redo). USA REF per essere
   * sempre coerente anche se chiamato in rapida sequenza. */
  const pushHistory = useCallback((
    newResult: ServiceProgramResult,
    kind: ActionKind,
    description: string,
    detail?: string,
  ) => {
    const action: ActionEntry = {
      id: ++actionIdRef.current,
      kind,
      timestamp: Date.now(),
      description,
      detail,
    };
    setActionLog(prev => [...prev, action]);
    const idx = historyIndexRef.current;
    setHistory(prev => {
      const truncated = prev.slice(0, idx + 1);
      return [...truncated, {
        result: cloneResult(newResult),
        customLabels: { ...customLabelsRef.current },
        action,
      }];
    });
    historyIndexRef.current = idx + 1;
    setHistoryIndex(idx + 1);
    setDirty(true);
  }, []);

  /** Aggiunge manualmente un nuovo turno macchina vuoto (#NEW). */
  const handleAddVehicleShift = useCallback((opts: {
    vehicleId: string;
    vehicleType: VehicleType;
    category: ServiceCategory;
  }) => {
    if (!result) return;
    const fifoOrder = (result.shifts.reduce((m, s) => Math.max(m, s.fifoOrder), 0) ?? 0) + 1;
    const newShift = createEmptyVehicleShift({ ...opts, fifoOrder });
    const newShifts = [...result.shifts, newShift];
    const newResult = recomputeSummary({ ...result, shifts: newShifts });
    setResult(newResult);
    setFreshShiftIds(prev => {
      const next = new Set(prev);
      next.add(opts.vehicleId);
      return next;
    });
    pushHistory(newResult, "drag", `➕ Nuovo turno ${opts.vehicleId} (${opts.vehicleType})`,
      `Categoria: ${opts.category}`);
    setShowAddVehicleDialog(false);
    toast.success("Turno macchina creato", { description: `${opts.vehicleId} aggiunto al piano (vuoto)` });
  }, [result, pushHistory]);

  const canUndo = historyIndex > 0 || (historyIndex === 0 && originalResult !== null);
  const canRedo = historyIndex < history.length - 1;

  const undo = useCallback(() => {
    const idx = historyIndexRef.current;
    if (idx <= 0) {
      // Torna all'originale
      if (originalResult && idx === 0) {
        setResult(cloneResult(originalResult));
        setCustomLabels({});
        historyIndexRef.current = -1;
        setHistoryIndex(-1);
        toast.info("Annullato — tornato allo stato iniziale");
      }
      return;
    }
    const target = history[idx - 1];
    setResult(cloneResult(target.result));
    setCustomLabels({ ...target.customLabels });
    historyIndexRef.current = idx - 1;
    setHistoryIndex(idx - 1);
    toast.info("Annullato", { description: target.action.description });
  }, [originalResult, history]);

  const redo = useCallback(() => {
    const idx = historyIndexRef.current;
    if (idx >= history.length - 1) return;
    const target = history[idx + 1];
    setResult(cloneResult(target.result));
    setCustomLabels({ ...target.customLabels });
    historyIndexRef.current = idx + 1;
    setHistoryIndex(idx + 1);
    toast.info("Ripristinato", { description: target.action.description });
  }, [history]);

  const resetToOriginal = useCallback(() => {
    if (!originalResult) return;
    if (!window.confirm("Annullare TUTTE le modifiche e tornare allo scenario originale?")) return;
    setResult(cloneResult(originalResult));
    setCustomLabels({});
    setModifications([]);
    setHistory([]);
    historyIndexRef.current = -1;
    setHistoryIndex(-1);
    setActionLog(prev => [...prev, {
      id: ++actionIdRef.current,
      kind: "reset",
      timestamp: Date.now(),
      description: "Reset completo allo stato iniziale",
    }]);
    setSavedId(null);
    setDirty(false);
    toast.success("Workspace resettata allo scenario originale");
  }, [originalResult]);

  // Shortcut da tastiera: cmd/ctrl+Z = undo, cmd/ctrl+shift+Z = redo
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return;
      if (e.key.toLowerCase() === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (e.key.toLowerCase() === "y") {
        e.preventDefault();
        redo();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [undo, redo]);

  // ── Stato re-ottimizzazione post-Intermodale ──
  const [reoptimizing, setReoptimizing] = useState(false);
  const [reoptimizeError, setReoptimizeError] = useState<string | null>(null);
  const [scheduleDiff, setScheduleDiff] = useState<ScheduleDiff | null>(null);
  const [diffOpen, setDiffOpen] = useState(false);
  const [baselineResult, setBaselineResult] = useState<ServiceProgramResult | null>(null);
  const [freshShiftIds, setFreshShiftIds] = useState<Set<string>>(new Set());

  // Build Gantt data from optimization result
  const routeColorMap = useMemo(
    () => result ? buildRouteColorMap(result.shifts) : new Map<string, string>(),
    [result],
  );
  /* I turni portati nell'AREA DI LAVORO spariscono dal gantt (niente doppioni):
   * tornano visibili quando li rimuovi dall'area. */
  const ganttRows = useMemo(
    () => {
      const rows = result ? shiftsToRows(result.shifts, customLabels) : [];
      return wwShiftIds.length ? rows.filter(r => !wwShiftIds.includes(r.id)) : rows;
    },
    [result, customLabels, wwShiftIds],
  );
  const ganttBars = useMemo(
    () => {
      const bars = result ? shiftsToBars(result.shifts, routeColorMap, depotMovementOverrides) : [];
      return wwShiftIds.length ? bars.filter(b => !wwShiftIds.includes(b.rowId)) : bars;
    },
    [result, routeColorMap, depotMovementOverrides, wwShiftIds],
  );
  /* ── Finestra di lavoro: adapter VehicleShift → colonne attività ── */
  const wwFmt = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const wwShifts = useMemo<WorkShiftView[]>(() => {
    if (!result) return [];
    return wwShiftIds
      .map(id => result.shifts.find(s => s.vehicleId === id))
      .filter((s): s is VehicleShift => !!s)
      .map(sh => {
        const unpacked = wwUnpacked.has(sh.vehicleId);
        const entries = unpacked ? sh.trips.filter(t => t.type === "trip") : sh.trips;
        return {
          id: sh.vehicleId,
          label: customLabels[sh.vehicleId] ?? sh.vehicleId,
          sub: `${sh.tripCount} corse · ${VEHICLE_SHORT[sh.vehicleType] || sh.vehicleType}`,
          unpacked,
          activities: entries.map((t, i) => ({
            id: t.type === "trip" ? t.tripId : `${sh.vehicleId}-x-${i}`,
            isTrip: t.type === "trip",
            kindLabel: t.type === "trip" ? (t.routeName || "Corsa") : t.type === "deadhead" ? "Fuorilinea" : "Deposito",
            kindColor: t.type === "trip" ? ((routeColorMap as any)[t.routeId] ?? "#38bdf8") : "#f59e0b",
            timeLabel: `${wwFmt(t.departureMin)}→${wwFmt(t.arrivalMin)}`,
            desc: `${t.firstStopName ?? ""} → ${t.lastStopName ?? ""}`,
            startMin: t.departureMin, endMin: t.arrivalMin,
            fromName: t.firstStopName ?? undefined, toName: t.lastStopName ?? undefined,
            vehicleLabel: VEHICLE_SHORT[sh.vehicleType] || sh.vehicleType,
          })),
        };
      });
  }, [result, wwShiftIds, wwUnpacked, customLabels, routeColorMap]);

  // Apertura finestra: le corse scoperte dello scenario entrano nel pool
  useEffect(() => {
    if (!wwOpen || !result) return;
    setWwPool(prev => {
      const have = new Set(prev.map(p => String(p.entry.tripId)));
      const extra = (result.unassigned ?? [])
        .filter((u: any) => u && u.tripId && !have.has(String(u.tripId)))
        .map((u: any) => ({ entry: { type: "trip", ...u } as ShiftTripEntry }));
      return extra.length ? [...prev, ...extra] : prev;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wwOpen]);

  /* ── Il lucchetto: il turno è deciso dall'operatore ──
   * Da bloccato non si tocca (trascinamenti, area di lavoro, scambi) e
   * «Ri-ottimizza» lo passa al solver come vincolo duro. Il flag vive sul
   * turno e si salva con lo scenario. */
  const lockedShiftIds = useMemo(
    () => new Set((result?.shifts ?? []).filter(s => s.locked).map(s => s.vehicleId)),
    [result],
  );
  const shiftOfTrip = useCallback((tripId: string): VehicleShift | undefined =>
    result?.shifts.find(s => s.trips.some(t => t.type === "trip" && String(t.tripId) === String(tripId))),
    [result]);
  /** Il primo turno bloccato coinvolto (per matricola o per corsa), oppure null. */
  const lockedInvolved = useCallback((shiftIds: (string | null | undefined)[], tripIds: string[] = []): string | null => {
    for (const id of shiftIds) if (id && lockedShiftIds.has(id)) return id;
    for (const tid of tripIds) {
      const owner = shiftOfTrip(tid);
      if (owner?.locked) return owner.vehicleId;
    }
    return null;
  }, [lockedShiftIds, shiftOfTrip]);
  const rifiutaPerLucchetto = useCallback((vehicleId: string) => {
    toast.error(`Turno ${customLabelsRef.current[vehicleId] ?? vehicleId} bloccato`, {
      description: "Sbloccalo dal lucchetto sulla riga per modificarne le corse.",
    });
  }, []);
  const toggleShiftLock = useCallback((vehicleId: string) => {
    if (!result) return;
    const sh = result.shifts.find(s => s.vehicleId === vehicleId);
    if (!sh) return;
    const ora = !sh.locked;
    const next: ServiceProgramResult = {
      ...result,
      shifts: result.shifts.map(s => s.vehicleId === vehicleId ? { ...s, locked: ora } : s),
    };
    setResult(next);
    const nome = customLabels[vehicleId] ?? vehicleId;
    const corse = sh.trips.filter(t => t.type === "trip").length;
    pushHistory(next, "lock",
      ora ? `Bloccato turno ${nome}` : `Sbloccato turno ${nome}`,
      ora ? `${corse} corse: il solver lo manterrà com'è` : `${corse} corse di nuovo libere`);
    if (ora) toast.success(`Turno ${nome} bloccato`, { description: "Ri-ottimizza lo manterrà com'è; nessuna modifica lo tocca." });
    else toast.info(`Turno ${nome} sbloccato`);
  }, [result, customLabels, pushHistory]);

  /* Spacchetta = DISSOLVE il turno: sparisce dal gantt, le sue corse diventano
   * card sciolte (scoperte finché non rimpacchettate → finiscono in unassigned). */
  const wwDissolve = useCallback((shiftIds: string[]) => {
    if (!result) return;
    const bloccato = lockedInvolved(shiftIds);
    if (bloccato) { rifiutaPerLucchetto(bloccato); return; }
    const ids = new Set(shiftIds);
    const freed: ShiftTripEntry[] = [];
    for (const s of result.shifts) {
      if (!ids.has(s.vehicleId)) continue;
      for (const t of s.trips) if (t.type === "trip") freed.push({ ...t });
    }
    if (!freed.length) return;
    const next = recomputeSummary({
      ...result,
      shifts: result.shifts.filter(s => !ids.has(s.vehicleId)),
      unassigned: [...(result.unassigned ?? []), ...freed],
    });
    setResult(next);
    pushHistory(next, "deadhead", `Finestra di lavoro · spacchettati ${shiftIds.length} turni`, `${freed.length} corse ora scoperte`);
    setWwPool(prev => [...prev, ...freed.map(entry => ({ entry }))]);
    setWwShiftIds(prev => prev.filter(id => !ids.has(id)));
  }, [result, pushHistory, lockedInvolved, rifiutaPerLucchetto]);

  /* Import corse scoperte da UDP sorelle con la stessa validità */
  const wwImport = useCallback(async () => {
    if (!projectIdFromUrl) { toast.info("Import disponibile solo nei progetti UDP"); return; }
    setWwImportBusy(true);
    try {
      const r = await fetch(`${getApiBase()}/api/scheduling/projects/${projectIdFromUrl}/uncovered-imports`, { credentials: "include" });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const data = await r.json();
      const sources: any[] = data.sources ?? [];
      const have = new Set(wwPool.map(p => String(p.entry.tripId)));
      let added = 0;
      const cards: Array<{ entry: ShiftTripEntry; importedFrom?: string; udpName?: string }> = [];
      for (const s of sources) for (const t of (s.trips ?? [])) {
        if (!t?.tripId || have.has(String(t.tripId))) continue;
        have.add(String(t.tripId));
        cards.push({ entry: { type: "trip", ...t } as ShiftTripEntry, importedFrom: s.scenarioId, udpName: s.udpName });
        added++;
      }
      if (!added) { toast.info("Nessuna corsa scoperta nelle UDP con la stessa validità"); return; }
      setWwPool(prev => [...prev, ...cards]);
      toast.success(`${added} corse scoperte importate`, { description: sources.map((s: any) => `${s.udpName}: ${(s.trips ?? []).length}`).join(" · ") });
    } catch (e: any) {
      toast.error("Import scoperte fallito", { description: e?.message });
    } finally { setWwImportBusy(false); }
  }, [wwPool]);

  const wwDrop = useCallback((rowId: string) => {
    if (!result?.shifts.some(s => s.vehicleId === rowId)) return;
    setWwShiftIds(ids => (ids.includes(rowId) ? ids : [...ids, rowId]));
    setWwOpen(true);
  }, [result]);

  /* copertura del piano: corse nei turni macchina / totali (scoperte = pool) */
  const wwCoverage = useMemo(() => {
    if (!result) return undefined;
    const inShifts = result.shifts.reduce((n, s) => n + s.trips.filter(t => t.type === "trip").length, 0);
    const inPool = wwPool.length;
    return { total: inShifts + inPool, uncovered: inPool };
  }, [result, wwPool]);

  /* Sidebar gantt della finestra: turni macchina NON ancora nell'area di lavoro */
  const wwAvailable = useMemo(() => {
    if (!result) return [];
    const inWin = new Set(wwShiftIds);
    return result.shifts
      .filter(s => !inWin.has(s.vehicleId))
      .map(s => ({
        id: s.vehicleId,
        label: customLabels[s.vehicleId] ?? s.vehicleId,
        sub: `${s.tripCount} corse · ${VEHICLE_SHORT[s.vehicleType] || s.vehicleType}`,
        color: "#f59e0b",
        segments: s.trips.filter(t => t.type === "trip").map(t => ({ startMin: t.departureMin, endMin: t.arrivalMin })),
      }));
  }, [result, wwShiftIds, customLabels]);

  /* ═══ Controlli TM: tipologia mezzo + vincoli del blocco (niente normativa
   *     guida — qui contano capienza, transitabilità, rete filoviaria,
   *     categoria di servizio e fattibilità dei trasferimenti a vuoto). ═══ */
  const wwRouteInfo = useMemo(() => {
    const m = new Map<string, { vehicleType: string; category: string }>();
    for (const r of result?.routeStats ?? []) m.set(String(r.routeId), { vehicleType: r.vehicleType, category: r.category });
    return m;
  }, [result]);
  /** Tipologia mezzo richiesta dalla corsa: dalla linea (routeStats) o dal
   * flag "mezzo ridotto" del solver. */
  const wwRequiredType = useCallback((t: ShiftTripEntry): VehicleType | null => {
    if (t.originalVehicle) return t.originalVehicle;
    const rt = wwRouteInfo.get(String(t.routeId))?.vehicleType;
    return rt && rt in VEHICLE_SIZE ? (rt as VehicleType) : null;
  }, [wwRouteInfo]);
  /** Tipologia mezzo del blocco = la più PICCOLA richiesta dalle corse.
   *  Il tipo dichiarato su una linea è il mezzo giusto e insieme il suo tetto
   *  fisico: sopra quella taglia la strada non regge. Il mezzo del blocco non
   *  può quindi superare la richiesta più restrittiva, e le linee più esigenti
   *  che convivono nel blocco risultano declassate di un gradino. */
  const wwBlockVehicleType = useCallback((trips: ShiftTripEntry[]): VehicleType | null => {
    let best: VehicleType | null = null;
    let soloFilobus = true;
    for (const t of trips) {
      const req = wwRequiredType(t);
      if (!req) continue;
      if (req !== "filobus") soloFilobus = false;
      if (!best || (VEHICLE_SIZE[req] ?? 2) < (VEHICLE_SIZE[best] ?? 2)) best = req;
    }
    // Il filobus vuole la rete elettrificata: vale solo se TUTTE le corse del
    // blocco sono di linee filoviarie, altrimenti si scende al pari taglia.
    if (best === "filobus" && !soloFilobus) return "12m";
    return best;
  }, [wwRequiredType]);
  /** Verifica un blocco di corse contro un tipo di mezzo: violazioni (bloccanti)
   * + avvisi (mezzo ridotto, categoria mista). */
  const wwBlockChecks = useCallback((trips: ShiftTripEntry[], vehicleType: VehicleType | null) => {
    const sorted = trips.filter(t => t.type === "trip").sort((a, b) => a.departureMin - b.departureMin);
    const violations: string[] = [];
    const warnings: string[] = [];
    for (let i = 1; i < sorted.length; i++) {
      const a = sorted[i - 1], b = sorted[i];
      if (b.departureMin < a.arrivalMin) {
        violations.push(`Corse sovrapposte: "${a.routeName}" e "${b.routeName}"`);
        continue;
      }
      const gap = b.departureMin - a.arrivalMin;
      const same = a.lastStopName && b.firstStopName
        && a.lastStopName.trim().toUpperCase() === b.firstStopName.trim().toUpperCase();
      if (!same && gap < 5) violations.push(`Trasferimento non fattibile: ${a.lastStopName ?? "?"} → ${b.firstStopName ?? "?"} in ${gap}′`);
    }
    if (vehicleType) {
      const vSize = VEHICLE_SIZE[vehicleType] ?? 2;
      for (const t of sorted) {
        const req = wwRequiredType(t);
        if (!req || req === vehicleType) continue;
        const rSize = VEHICLE_SIZE[req] ?? 2;
        if (vehicleType === "filobus") {
          violations.push(`"${t.routeName}": il filobus circola solo sulla rete filoviaria — questa linea richiede ${VEHICLE_LABELS[req]}`);
        } else if (req === "filobus") {
          warnings.push(`"${t.routeName}": linea filoviaria servita con ${VEHICLE_LABELS[vehicleType]}`);
        } else if (vSize > rSize) {
          // Sagoma: il mezzo è più grande di quanto la strada regga.
          violations.push(`"${t.routeName}": percorso da ${VEHICLE_LABELS[req]} — ${VEHICLE_LABELS[vehicleType]} non transitabile`);
        } else if (rSize - vSize > 1) {
          violations.push(`"${t.routeName}": doppio declassamento — richiesto ${VEHICLE_LABELS[req]}, il turno è ${VEHICLE_LABELS[vehicleType]}`);
        } else {
          warnings.push(`"${t.routeName}": mezzo ridotto — richiesto ${VEHICLE_LABELS[req]} su ${VEHICLE_LABELS[vehicleType]} (capienza)`);
        }
      }
    }
    const cats = new Set(sorted.map(t => wwRouteInfo.get(String(t.routeId))?.category).filter(Boolean));
    if (cats.size > 1) warnings.push("Blocco misto urbano/extraurbano: verifica percorrenze e tariffe km");
    return { violations, warnings, sorted };
  }, [wwRequiredType, wwRouteInfo]);

  /* Rimpacchetta (TM): corse selezionate → turno NUOVO con fuorilinea
   * rigenerati e matricola automatica; i turni sorgente tengono le corse
   * non selezionate (i loro vuoti vengono rigenerati, i vuoti orfani puliti).
   * La tipologia del mezzo la rileva dal blocco (la più restrittiva richiesta). */
  const wwRepack = useCallback((onlyIds?: string[]) => {
    const sel = onlyIds && onlyIds.length ? new Set(onlyIds) : wwSelected;
    if (!result || sel.size === 0) return;
    const srcIds = new Set(wwShiftIds);
    const chosen: ShiftTripEntry[] = [];
    for (const s of result.shifts) {
      if (!srcIds.has(s.vehicleId)) continue;
      for (const t of s.trips) if (t.type === "trip" && sel.has(t.tripId)) chosen.push({ ...t });
    }
    // + corse sciolte selezionate (nell'ORDINE delle card)
    const chosenPool = wwPool.filter(p => sel.has(String(p.entry.tripId)));
    for (const p of chosenPool) chosen.push({ ...p.entry });
    if (!chosen.length) return;
    const bloccato = lockedInvolved([], chosen.map(t => String(t.tripId)));
    if (bloccato) { rifiutaPerLucchetto(bloccato); return; }
    chosen.sort((a, b) => a.departureMin - b.departureMin);
    for (let i = 1; i < chosen.length; i++) {
      if (chosen[i].departureMin < chosen[i - 1].arrivalMin) {
        toast.error("Corse sovrapposte", {
          description: `"${chosen[i - 1].routeName}" e "${chosen[i].routeName}" si accavallano: il turno non può chiudersi.`,
        });
        return;
      }
    }
    const newId = nextVehicleId(result.shifts.map(s => s.vehicleId), "M");
    const srcShift = result.shifts.find(s => srcIds.has(s.vehicleId)) ?? result.shifts[0]
      ?? createEmptyVehicleShift({ vehicleId: newId, vehicleType: "12m", category: "urbano", fifoOrder: 1 });
    // tipologia del mezzo rilevata dal blocco: la più impegnativa fra le corse
    const reqType = wwBlockVehicleType(chosen) ?? srcShift.vehicleType;
    const { violations: vViol, warnings: vWarn } = wwBlockChecks(chosen, reqType);
    if (vViol.length) { toast.error("Il turno non può chiudersi", { description: vViol[0] }); return; }
    if (vWarn.length) toast.warning("Attenzione tipologia mezzo", { description: vWarn[0] });
    const newShift = recomputeShift({ ...srcShift, vehicleId: newId, vehicleType: reqType, trips: chosen });
    const remaining = result.shifts.map(s => {
      if (!srcIds.has(s.vehicleId)) return s;
      return recomputeShift({ ...s, trips: s.trips.filter(t => t.type === "trip" && !sel.has(t.tripId)) });
    });
    const chosenIds = new Set(chosen.map(t => String(t.tripId)));
    let next: ServiceProgramResult = {
      ...result,
      shifts: [...remaining, newShift],
      // invariante: la corsa rimpacchettata NON è più scoperta
      unassigned: (result.unassigned ?? []).filter((u: any) => !chosenIds.has(String(u?.tripId))),
    };
    const pr = pruneEmptyShifts(next); next = pr.result;
    const rg = regenerateMissingDeadheads(next); next = rg.result;
    next = recomputeSummary(next);
    setResult(next);
    pushHistory(next, "deadhead", `Finestra di lavoro · rimpacchettato ${newId}`,
      `${chosen.length} corse · ${rg.added} fuorilinea rigenerati · ${pr.removed} turni vuoti eliminati`);
    // il turno chiuso resta NELL'AREA come card compatta: si consegna al gantt
    // trascinandolo sulla sidebar (scelta esplicita dell'operatore).
    setWwShiftIds(prev => (prev.includes(newId) ? prev : [...prev, newId]));
    setWwClosedIds(prev => [...prev, newId]);
    // il pool tiene le corse NON usate (restano nell'area, requisito 2);
    // le importate rimpacchettate vanno tolte dalle scoperte della UDP sorgente
    const importedPacked = chosenPool.filter(p => p.importedFrom);
    setWwPool(prev => prev.filter(p => !chosenIds.has(String(p.entry.tripId))));
    setWwSelected(prev => new Set([...prev].filter(id => !chosenIds.has(id))));
    if (importedPacked.length) {
      void (async () => {
        const bySrc = new Map<string, string[]>();
        for (const p of importedPacked) {
          bySrc.set(p.importedFrom!, [...(bySrc.get(p.importedFrom!) ?? []), String(p.entry.tripId)]);
        }
        for (const [scenId, tripIds] of bySrc) {
          try {
            const base = getApiBase();
            const gr = await fetch(`${base}/api/service-program/scenarios/${scenId}`, { credentials: "include" });
            if (!gr.ok) continue;
            const sc = await gr.json();
            const rm = new Set(tripIds);
            const newUn = ((sc.result?.unassigned ?? []) as any[]).filter(u => !rm.has(String(u?.tripId)));
            await fetch(`${base}/api/service-program/scenarios/${scenId}`, {
              method: "PUT", credentials: "include",
              headers: { "Content-Type": "application/json" },
              /* ritocco automatico: se il roster usa quella fonte non si tocca (né si versiona) */
              body: JSON.stringify({ name: sc.name, result: { ...sc.result, unassigned: newUn }, nonVersionare: true }),
            });
          } catch { /* best-effort: la fonte resta da riallineare a mano */ }
        }
        toast.info(`Scoperte aggiornate nelle UDP di origine (${bySrc.size})`);
      })();
    }
    toast.success(`Turno macchina ${newId} chiuso (${VEHICLE_SHORT[reqType] || reqType})`, {
      description: `${chosen.length} corse · ${rg.added} fuorilinea rigenerati · resta nell'area come card compatta: trascinala sulla sidebar per consegnarla al gantt.`,
    });
  }, [result, wwShiftIds, wwSelected, wwPool, wwBlockVehicleType, wwBlockChecks, pushHistory, lockedInvolved, rifiutaPerLucchetto]);

  /* Verifica LIVE della selezione: tipologia mezzo
   * risultante + vincoli + costo ≈ € (ore servizio × costo orario scenario). */
  const wwPreviewIds = useCallback(async (ids: string[]): Promise<{ type: string | null; valid?: boolean; violations?: string[]; costEuro?: number | null } | null> => {
    if (!result) return null;
    const sel = new Set(ids.map(String));
    const chosen: ShiftTripEntry[] = [];
    const srcIds = new Set(wwShiftIds);
    for (const s of result.shifts) {
      if (!srcIds.has(s.vehicleId)) continue;
      for (const t of s.trips) if (t.type === "trip" && sel.has(String(t.tripId))) chosen.push({ ...t });
    }
    for (const p of wwPool) if (sel.has(String(p.entry.tripId))) chosen.push({ ...p.entry });
    if (!chosen.length) return null;
    const vt = wwBlockVehicleType(chosen)
      ?? result.shifts.find(s => srcIds.has(s.vehicleId))?.vehicleType ?? "12m";
    const { violations, warnings } = wwBlockChecks(chosen, vt);
    const serviceMin = chosen.reduce((a, t) => a + Math.max(0, t.arrivalMin - t.departureMin), 0);
    const rate = Number(result.costs?.costPerServiceHour)
      || (Number(result.costs?.totalDailyCost) > 0 && Number(result.summary?.totalServiceHours) > 0
        ? Number(result.costs.totalDailyCost) / Number(result.summary.totalServiceHours) : 0);
    return {
      type: VEHICLE_LABELS[vt] ?? String(vt),
      valid: violations.length === 0,
      violations: [...violations, ...warnings],
      costEuro: rate > 0 ? Math.round((serviceMin / 60) * rate) : null,
    };
  }, [result, wwShiftIds, wwPool, wwBlockVehicleType, wwBlockChecks]);

  /* Il ricalcolo in corso: uscendo dall'area di lavoro o rilanciando si chiude la
   * richiesta, e il server ferma il calcolo (dalla 2.6 gira in coda: altrimenti
   * resterebbe vivo e conterebbe nei 3 calcoli dell'utente). */
  const calcoloRef = React.useRef<AbortController | null>(null);
  useEffect(() => () => { calcoloRef.current?.abort(); }, []);
  const nuovoCalcolo = useCallback(() => {
    calcoloRef.current?.abort();
    const c = new AbortController();
    calcoloRef.current = c;
    return c;
  }, []);
  const fineCalcolo = useCallback((c: AbortController) => {
    if (calcoloRef.current !== c) return;
    calcoloRef.current = null;
    setReoptimizing(false);
  }, []);

  /** Ricostruisce un turno macchina con un nuovo set di corse: i vuoti vengono
   * rigenerati globalmente da regenerateMissingDeadheads dopo la modifica. */
  const wwRebuildVehicleShift = useCallback((s: VehicleShift, trips: ShiftTripEntry[]): VehicleShift => {
    const sorted = trips.filter(t => t.type === "trip").sort((a, b) => a.departureMin - b.departureMin);
    return recomputeShift({ ...s, trips: sorted });
  }, []);

  /* ── SPOSTA CORSE (drag nell'Area di lavoro): dentro un turno, fuori da un
   *    turno (→ scoperta) o fra due turni, con controllo tipologia mezzo. ── */
  const wwMoveTrips = useCallback((tripIds: string[], targetShiftId: string | null) => {
    if (!result || tripIds.length === 0) return;
    const bloccato = lockedInvolved([targetShiftId], tripIds);
    if (bloccato) { rifiutaPerLucchetto(bloccato); return; }
    const idSet = new Set(tripIds.map(String));
    const moved: ShiftTripEntry[] = [];
    const fromPoolIds = new Set<string>();
    for (const p of wwPool) if (idSet.has(String(p.entry.tripId))) {
      moved.push({ ...p.entry });
      fromPoolIds.add(String(p.entry.tripId));
    }
    let shifts = result.shifts.map(s => {
      const own = s.trips.filter(t => t.type === "trip");
      const taken = own.filter(t => idSet.has(String(t.tripId)));
      if (!taken.length) return s;
      for (const t of taken) moved.push({ ...t });
      const rest = own.filter(t => !idSet.has(String(t.tripId)));
      if (!rest.length) return null;                     // turno svuotato → sparisce
      return wwRebuildVehicleShift(s, rest);
    }).filter((s): s is VehicleShift => !!s);
    if (!moved.length) return;
    if (targetShiftId) {
      const target = shifts.find(s => s.vehicleId === targetShiftId);
      if (!target) { toast.error("Turno di destinazione non trovato"); return; }
      const merged = [...target.trips.filter(t => t.type === "trip"), ...moved];
      const { violations, warnings } = wwBlockChecks(merged, target.vehicleType);
      if (violations.length) { toast.error("Spostamento bloccato", { description: violations[0] }); return; }
      if (warnings.length) toast.warning("Attenzione tipologia mezzo", { description: warnings[0] });
      shifts = shifts.map(s => s.vehicleId === targetShiftId ? wwRebuildVehicleShift(s, merged) : s);
    }
    const movedIds = new Set(moved.map(t => String(t.tripId)));
    // estratte: nel pool/scoperte SOLO quelle che non c'erano già
    const freshOut = targetShiftId ? [] : moved.filter(t => !fromPoolIds.has(String(t.tripId)));
    let next: ServiceProgramResult = {
      ...result,
      shifts,
      unassigned: targetShiftId
        ? (result.unassigned ?? []).filter((u: any) => !movedIds.has(String(u?.tripId)))
        : [...(result.unassigned ?? []), ...freshOut],
    };
    const pr = pruneEmptyShifts(next); next = pr.result;
    const rg = regenerateMissingDeadheads(next); next = rg.result;
    next = recomputeSummary(next);
    setResult(next);
    pushHistory(next, "deadhead", targetShiftId
      ? `Area di lavoro · ${moved.length} corse → ${targetShiftId}`
      : `Area di lavoro · ${moved.length} corse estratte (scoperte)`,
      `${rg.added} fuorilinea rigenerati · ${pr.removed} turni vuoti eliminati`);
    const emptied = result.shifts.filter(s => !next.shifts.some(k => k.vehicleId === s.vehicleId)).map(s => s.vehicleId);
    if (emptied.length) setWwShiftIds(prev => prev.filter(id => !emptied.includes(id)));
    if (targetShiftId) {
      setWwPool(prev => prev.filter(p => !movedIds.has(String(p.entry.tripId))));
      toast.success(`${moved.length} cors${moved.length === 1 ? "a" : "e"} → ${targetShiftId}`, { description: "Vuoti rigenerati e totali ricalcolati." });
    } else {
      setWwPool(prev => [...prev, ...freshOut.map(entry => ({ entry }))]);
      toast.info(`${moved.length} cors${moved.length === 1 ? "a" : "e"} estratt${moved.length === 1 ? "a" : "e"}: ora SCOPERTE`, { description: "Rimpacchettale in un turno per coprirle." });
    }
  }, [result, wwPool, wwRebuildVehicleShift, wwBlockChecks, pushHistory, lockedInvolved, rifiutaPerLucchetto]);

  /* "Dove la metto?" (TM): prova la corsa scoperta in OGNI turno macchina —
   * accettano solo quelli senza conflitti di orario né di tipologia mezzo. */
  const wwSuggestFor = useCallback((tripId: string) => {
    if (!result) return;
    const entry = wwPool.find(p => String(p.entry.tripId) === tripId)?.entry;
    if (!entry) return;
    const results: Array<{ shiftId: string; type: string; note: string | null }> = [];
    for (const s of result.shifts) {
      const merged = [...s.trips.filter(t => t.type === "trip"), { ...entry }];
      const { violations, warnings } = wwBlockChecks(merged, s.vehicleType);
      if (violations.length || warnings.length) continue;
      results.push({
        shiftId: s.vehicleId,
        type: VEHICLE_SHORT[s.vehicleType] || s.vehicleType,
        note: (s as any).residenzaName ?? null,
      });
    }
    setWwSuggest({ tripId, results });
  }, [result, wwPool, wwBlockChecks]);

  /* Verifica puntuale del turno macchina: checklist mezzo/vincoli (senza
   * normativa guida, che qui non si applica). */
  const wwVerifyShift = useCallback((shiftId: string) => {
    const sh = result?.shifts.find(s => s.vehicleId === shiftId);
    if (!sh) return;
    const { violations, warnings } = wwBlockChecks(sh.trips, sh.vehicleType);
    const checks = [
      { ok: !violations.some(v => v.startsWith("Corse sovrapposte")), label: "Nessuna sovrapposizione fra corse" },
      { ok: !violations.some(v => v.startsWith("Trasferimento non fattibile")), label: "Trasferimenti a vuoto fattibili" },
      { ok: !violations.some(v => v.includes("filoviaria") || v.includes("transitabile")), label: "Tipologia mezzo compatibile (infrastruttura)" },
      { ok: !warnings.some(w => w.includes("mezzo ridotto")), label: "Capienza adeguata (nessun mezzo ridotto)" },
      { ok: !warnings.some(w => w.includes("misto")), label: "Categoria di servizio omogenea" },
    ];
    setWwVerify({ shiftId, type: VEHICLE_LABELS[sh.vehicleType] ?? sh.vehicleType, checks, violations: [...violations, ...warnings] });
  }, [result, wwBlockChecks]);

  /* Stampa foglio-turno del SINGOLO turno macchina dalla card. */
  const wwPrintShift = useCallback((shiftId: string) => {
    const sh = result?.shifts.find(s => s.vehicleId === shiftId);
    if (!sh || !result) { toast.error("Turno non trovato"); return; }
    exportScenarioToPrint(
      { ...result, shifts: [sh] },
      { scenarioName: `Foglio turno ${customLabels[shiftId] ?? shiftId}`, columnsPerPage: 1, orientation: "portrait", customLabels },
    );
  }, [result, customLabels]);

  /* Scambio DIRETTO di due corse fra due turni macchina diversi (swap 1↔1). */
  const wwSwapTrips = useCallback((aId: string, bId: string) => {
    if (!result) return;
    const ownerOf = (tid: string) => result.shifts.find(s => s.trips.some(t => t.type === "trip" && String(t.tripId) === tid));
    const shA = ownerOf(aId), shB = ownerOf(bId);
    if (!shA || !shB || shA.vehicleId === shB.vehicleId) { toast.error("Seleziona due corse in due turni diversi"); return; }
    if (shA.locked) { rifiutaPerLucchetto(shA.vehicleId); return; }
    if (shB.locked) { rifiutaPerLucchetto(shB.vehicleId); return; }
    const tripsOf = (s: VehicleShift) => s.trips.filter(t => t.type === "trip");
    const tripA = tripsOf(shA).find(t => String(t.tripId) === aId)!;
    const tripB = tripsOf(shB).find(t => String(t.tripId) === bId)!;
    const newA = [...tripsOf(shA).filter(t => String(t.tripId) !== aId), { ...tripB }];
    const newB = [...tripsOf(shB).filter(t => String(t.tripId) !== bId), { ...tripA }];
    for (const [sh, arr] of [[shA, newA], [shB, newB]] as const) {
      const { violations, warnings } = wwBlockChecks(arr, sh.vehicleType);
      if (violations.length) { toast.error(`Scambio impossibile in ${sh.vehicleId}`, { description: violations[0] }); return; }
      if (warnings.length) toast.warning(`Attenzione su ${sh.vehicleId}`, { description: warnings[0] });
    }
    let next: ServiceProgramResult = {
      ...result,
      shifts: result.shifts.map(s =>
        s.vehicleId === shA.vehicleId ? wwRebuildVehicleShift(s, newA)
        : s.vehicleId === shB.vehicleId ? wwRebuildVehicleShift(s, newB)
        : s),
    };
    const rg = regenerateMissingDeadheads(next);
    next = recomputeSummary(rg.result);
    setResult(next);
    pushHistory(next, "deadhead", `Area di lavoro · scambio corse ${shA.vehicleId} ⇄ ${shB.vehicleId}`, `${rg.added} fuorilinea rigenerati`);
    toast.success(`Scambio ${shA.vehicleId} ⇄ ${shB.vehicleId}`, { description: "Vuoti rigenerati e totali ricalcolati." });
  }, [result, wwRebuildVehicleShift, wwBlockChecks, pushHistory, rifiutaPerLucchetto]);

  const stopOptions = useMemo(() => {
    if (!result) return [] as string[];
    const set = new Set<string>();
    for (const shift of result.shifts) {
      for (const t of shift.trips) {
        if (t.firstStopName?.trim()) set.add(t.firstStopName.trim());
        if (t.lastStopName?.trim()) set.add(t.lastStopName.trim());
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b, "it"));
  }, [result]);

  // Map vehicleId → VehicleShift for quick lookup
  // (kept for future extensions; currently unused)

  /* ── Rename row (turno macchina) ── */
  const handleRowRename = useCallback((rowId: string, newLabel: string) => {
    const oldLabel = customLabels[rowId] ?? rowId;
    setCustomLabels(prev => ({ ...prev, [rowId]: newLabel }));
    if (result) {
      pushHistory(
        result,
        "rename",
        `Rinominato turno ${rowId}`,
        `${oldLabel} → ${newLabel}`,
      );
    }
    toast.success("Turno rinominato", { description: `${rowId} → ${newLabel}` });
  }, [customLabels, result, pushHistory]);

  /* ── Apply CRUD su deadhead dal DeadheadEditorDialog ── */
  const handleDeadheadApply = useCallback((newResult: ServiceProgramResult, change: DeadheadChange) => {
    // Auto-elimina turni macchina rimasti senza corse
    const { result: pruned, removed } = pruneEmptyShifts(newResult);
    setResult(pruned);
    setDirty(true);
    if (removed > 0) {
      pushHistory(pruned, "deadhead",
        `${change.description} · ${removed} turn${removed === 1 ? "o vuoto eliminato" : "i vuoti eliminati"}`,
        `Operazione: ${change.operation}`);
      toast.info(`${removed} turn${removed === 1 ? "o macchina vuoto eliminato" : "i macchina vuoti eliminati"}`);
    } else {
      pushHistory(pruned, "deadhead", change.description, `Operazione: ${change.operation}`);
    }
  }, [pushHistory]);

  const { deleteEntry, findEntryIndexByDeparture, upsertDeadhead } = useDeadheadOperations({
    result,
    customLabels,
    onApply: handleDeadheadApply,
  });

  const handleBarClick = useCallback((bar: GanttBar) => {
    const t = bar.meta?.type as string | undefined;
    if (!t || t === "trip") return;
    setSelectedBarId(bar.id);
  }, []);

  /* ── Modifica/eliminazione movimenti deposito sintetici (pull-out / pull-in) ──
   * durationMin = 0 → la barra sintetica viene nascosta (eliminata).
   * durationMin > 0 → durata custom della barra in minuti.
   */
  const handleDepotMovementChange = useCallback((
    vehicleId: string,
    kind: "pullOut" | "pullIn",
    durationMin: number,
  ) => {
    setDepotMovementOverrides(prev => {
      const next = { ...prev };
      const cur = { ...(next[vehicleId] ?? {}) };
      if (kind === "pullOut") cur.pullOutMin = Math.max(0, Math.round(durationMin));
      else cur.pullInMin = Math.max(0, Math.round(durationMin));
      next[vehicleId] = cur;
      return next;
    });
    if (result) {
      const label = customLabels[vehicleId] ?? vehicleId;
      const action = durationMin === 0 ? "Eliminato" : `Aggiornato a ${durationMin}′`;
      const what = kind === "pullOut" ? "uscita deposito" : "rientro deposito";
      pushHistory(result, "deadhead", `${action} ${what} su ${label}`);
      toast.success(`${action} ${what} su ${label}`);
    }
  }, [result, customLabels, pushHistory]);

  const handleDeleteSelectedBar = useCallback((bar: GanttBar) => {
    const t = bar.meta?.type as string | undefined;
    if (!t) return;

    if (t === "pullout" || t === "pullin") {
      handleDepotMovementChange(bar.rowId, t === "pullout" ? "pullOut" : "pullIn", 0);
      setSelectedBarId(null);
      return;
    }

    if (t === "deadhead" || t === "depot") {
      const idx = findEntryIndexByDeparture(bar.rowId, t, bar.startMin);
      if (idx >= 0) {
        deleteEntry(bar.rowId, idx);
        setSelectedBarId(null);
      }
    }
  }, [deleteEntry, findEntryIndexByDeparture, handleDepotMovementChange]);

  const handleEditSelectedBar = useCallback((bar: GanttBar) => {
    const t = bar.meta?.type as string | undefined;
    if (!t || t === "trip") return;
    setDeadheadDialogFocus({
      vehicleId: bar.rowId,
      entryDepartureMin: t === "deadhead" || t === "depot" ? bar.startMin : undefined,
      entryType: t as "deadhead" | "depot" | "pullout" | "pullin",
    });
    setDeadheadDialogOpen(true);
  }, []);

  const handleBarContextMenu = useCallback((bar: GanttBar, anchor: { x: number; y: number; side?: "left" | "right" }) => {
    if ((bar.meta?.type as string | undefined) !== "trip") return;
    if (lockedShiftIds.has(bar.rowId)) { rifiutaPerLucchetto(bar.rowId); return; }
    setTripContextMenu({ open: true, anchor, tripBar: bar });
  }, [lockedShiftIds, rifiutaPerLucchetto]);

  const openInlineInsertFromTrip = useCallback((
    tripBar: GanttBar,
    mode: "before" | "after",
    anchor: { x: number; y: number },
  ) => {
    if (!result) return;
    const shift = result.shifts.find(s => s.vehicleId === tripBar.rowId);
    if (!shift) return;
    const tripIdx = shift.trips.findIndex(t => t.type === "trip" && t.tripId === tripBar.id);
    if (tripIdx < 0) return;

    const currentTrip = shift.trips[tripIdx];
    const prev = tripIdx > 0 ? shift.trips[tripIdx - 1] : null;
    const next = tripIdx < shift.trips.length - 1 ? shift.trips[tripIdx + 1] : null;

    const insertStartMin = mode === "after"
      ? currentTrip.arrivalMin
      : (prev?.arrivalMin ?? Math.max(0, currentTrip.departureMin - 1));
    const gapEndMin = mode === "after"
      ? (next?.departureMin ?? currentTrip.arrivalMin + 60)
      : currentTrip.departureMin;
    const gapMin = Math.max(0, gapEndMin - insertStartMin);

    const defaultFromStop = mode === "after"
      ? (currentTrip.lastStopName ?? "")
      : (prev?.lastStopName ?? currentTrip.firstStopName ?? "");
    const defaultToStop = mode === "after"
      ? (next?.firstStopName ?? currentTrip.lastStopName ?? "")
      : (currentTrip.firstStopName ?? "");

    setInlineDeadhead({
      open: true,
      anchor: { x: anchor.x + 8, y: anchor.y + 8 },
      vehicleId: shift.vehicleId,
      insertType: "deadhead",
      mode,
      tripId: tripBar.id,
      gapMin,
      defaultFromStop,
      defaultToStop,
      insertStartMin,
    });
    setTripContextMenu({ open: false, anchor: null, tripBar: null });
  }, [result]);

  const openInlineInsert = useCallback((mode: "before" | "after") => {
    if (!tripContextMenu.tripBar || !tripContextMenu.anchor) return;
    openInlineInsertFromTrip(tripContextMenu.tripBar, mode, tripContextMenu.anchor);
  }, [tripContextMenu, openInlineInsertFromTrip]);

  const handleInsertInline = useCallback((data: {
    fromStop: string;
    toStop: string;
    km: number;
    durationMin: number;
  }) => {
    if (!inlineDeadhead || !result) return;
    const arrivalMin = inlineDeadhead.insertStartMin + Math.max(1, Math.round(data.durationMin));

    if (inlineDeadhead.insertType === "deadhead") {
      upsertDeadhead({
        vehicleId: inlineDeadhead.vehicleId,
        departureMin: inlineDeadhead.insertStartMin,
        arrivalMin,
        km: Math.max(0, data.km),
        fromStop: data.fromStop,
        toStop: data.toStop,
        replaceIdx: null,
      });
    } else {
      const shift = result.shifts.find(s => s.vehicleId === inlineDeadhead.vehicleId);
      if (!shift) return;
      const entry: ShiftTripEntry = {
        type: "depot",
        tripId: `dep_${inlineDeadhead.vehicleId}_${inlineDeadhead.insertStartMin}`,
        routeId: "",
        routeName: "Sosta deposito",
        headsign: null,
        departureTime: `${String(Math.floor(inlineDeadhead.insertStartMin / 60)).padStart(2, "0")}:${String(inlineDeadhead.insertStartMin % 60).padStart(2, "0")}:00`,
        arrivalTime: `${String(Math.floor(arrivalMin / 60)).padStart(2, "0")}:${String(arrivalMin % 60).padStart(2, "0")}:00`,
        departureMin: inlineDeadhead.insertStartMin,
        arrivalMin,
        durationMin: Math.max(1, Math.round(data.durationMin)),
        firstStopName: data.fromStop,
        lastStopName: data.toStop,
      };
      const updatedShifts = result.shifts.map(s => {
        if (s.vehicleId !== shift.vehicleId) return s;
        const trips = [...s.trips];
        let insertAt = trips.findIndex(t => t.departureMin > entry.departureMin);
        if (insertAt < 0) insertAt = trips.length;
        trips.splice(insertAt, 0, entry);
        return recomputeShift({ ...s, trips });
      });
      handleDeadheadApply(
        recomputeSummary({ ...result, shifts: updatedShifts }),
        {
          vehicleId: inlineDeadhead.vehicleId,
          operation: "add",
          description: `Aggiunta sosta deposito su ${inlineDeadhead.vehicleId} (${Math.max(1, Math.round(data.durationMin))}′)`,
        },
      );
      toast.success("Sosta deposito inserita");
    }

    setInlineDeadhead(null);
  }, [inlineDeadhead, result, upsertDeadhead, handleDeadheadApply]);

  useEffect(() => {
    if (!tripContextMenu.open) return;
    const close = () => setTripContextMenu({ open: false, anchor: null, tripBar: null });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("click", close);
    window.addEventListener("contextmenu", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("contextmenu", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [tripContextMenu.open]);

  const estimateInlineDeadhead = useCallback((
    fromStop: string,
    toStop: string,
    category: ServiceCategory,
  ) => calculateDeadhead({
    fromStop,
    toStop,
    category,
    deadheadMatrix,
  }), [deadheadMatrix]);

  /* ── Smart suggestions: find compatible shifts for a trip bar ──
   * Scoring (lower = better):
   *   gap  (minuti dal turno adiacente)                     → preferito gap basso ma ≥ MIN_LAYOVER_DIFFERENT_TERMINAL
   *   bonus same-route (-50) se la corsa adiacente ha stessa routeId
   *   bonus stesso capolinea (-30) se l'entry adiacente arriva/parte dallo stesso stop
   *   penale se shift quasi vuoto (+100) per non spalmare 1 corsa per veicolo
   */
  const getSuggestions = useCallback((bar: GanttBar): GanttSuggestion[] => {
    if (!result) return [];
    if (bar.meta?.type !== "trip") return [];
    const fromVehicleType = bar.meta?.vehicleType as VehicleType | undefined;
    const barRouteId = bar.meta?.routeId as string | undefined;
    // Buffer minimo (minuti) intorno alla slot. 0 = stesso capolinea consentito.
    const MIN_GAP = 0;

    // Trova lo stop di partenza/arrivo della barra dalla shift sorgente (per match capolinea)
    let barFirstStop: string | undefined;
    let barLastStop: string | undefined;
    const srcShift = result.shifts.find(s => s.vehicleId === bar.rowId);
    if (srcShift) {
      const srcEntry = srcShift.trips.find(t => t.type === "trip" && t.tripId === bar.id);
      if (srcEntry && srcEntry.type === "trip") {
        barFirstStop = srcEntry.firstStopName;
        barLastStop = srcEntry.lastStopName;
      }
    }

    type Cand = {
      rowId: string; label: string; reason: string; detail: string;
      gap: number; sameRoute: boolean; sameTerminal: boolean; score: number;
    };
    const candidates: Cand[] = [];

    for (const shift of result.shifts) {
      if (shift.vehicleId === bar.rowId) continue;
      if (shift.locked) continue;                    // il lucchetto: non riceve corse
      if (fromVehicleType && shift.vehicleType !== fromVehicleType) continue;
      const isEmptyShift = shift.trips.length === 0;
      const isFreshEmptyShift = isEmptyShift && freshShiftIds.has(shift.vehicleId);

      // Verifica conflitti e cerca le corse adiacenti (prima e dopo)
      let conflict = false;
      let tightestGap = Number.POSITIVE_INFINITY;
      let neighborBefore: ShiftTripEntry | null = null;
      let neighborAfter: ShiftTripEntry | null = null;

      for (const entry of shift.trips) {
        if (entry.type === "depot") continue;
        if (bar.startMin < entry.arrivalMin && bar.endMin > entry.departureMin) {
          conflict = true;
          break;
        }
        if (entry.arrivalMin <= bar.startMin) {
          const gap = bar.startMin - entry.arrivalMin;
          if (gap < tightestGap) {
            tightestGap = gap;
            neighborBefore = entry;
            neighborAfter = null;
          }
        } else if (entry.departureMin >= bar.endMin) {
          const gap = entry.departureMin - bar.endMin;
          if (gap < tightestGap) {
            tightestGap = gap;
            neighborAfter = entry;
            neighborBefore = null;
          }
        }
      }
      if (conflict) continue;
      if (tightestGap < MIN_GAP) continue;

      const neighbor = neighborBefore ?? neighborAfter;
      const sameRoute = !!(neighbor && neighbor.type === "trip" && neighbor.routeId === barRouteId);
      let sameTerminal = false;
      if (neighbor && neighbor.type === "trip") {
        if (neighborBefore) {
          // arrivo del vicino == partenza della corsa
          sameTerminal = !!(neighbor.lastStopName && barFirstStop && neighbor.lastStopName === barFirstStop);
        } else {
          // partenza del vicino == arrivo della corsa
          sameTerminal = !!(neighbor.firstStopName && barLastStop && neighbor.firstStopName === barLastStop);
        }
      }

      // Score: gap basso = meglio, bonus same-route + same-terminal, penalità per shift quasi vuoto
      let score = isEmptyShift
        ? (isFreshEmptyShift ? 5 : 35)
        : (tightestGap === Number.POSITIVE_INFINITY ? 9999 : tightestGap);
      if (!isEmptyShift) {
        if (sameRoute) score -= 50;
        if (sameTerminal) score -= 30;
        if (shift.tripCount <= 1) score += 100;
      }

      const label = customLabels[shift.vehicleId] ?? shift.vehicleId;
      const vShort = VEHICLE_SHORT[shift.vehicleType] || shift.vehicleType;
      const tags: string[] = [];
      if (isFreshEmptyShift) tags.push("nuovo turno");
      if (isEmptyShift) tags.push("vuoto");
      if (sameRoute) tags.push("stessa linea");
      if (sameTerminal) tags.push("stesso capolinea");
      const tagStr = tags.length ? ` · ${tags.join(" · ")}` : "";
      const reason = `${vShort} · ${shift.tripCount} corse${tagStr}`;

      let qual = "";
      if (tightestGap <= 5) qual = "🎯 ideale";
      else if (tightestGap <= 15) qual = "buono";
      else if (tightestGap <= 30) qual = "ok";
      else qual = "largo";
      const detail = isEmptyShift
        ? "contenitore libero"
        : (tightestGap === Number.POSITIVE_INFINITY
          ? "libero"
          : `${qual} · ${Math.round(tightestGap)}′`);

      candidates.push({
        rowId: shift.vehicleId, label, reason, detail,
        gap: tightestGap, sameRoute, sameTerminal, score,
      });
    }

    candidates.sort((a, b) => a.score - b.score);
    return candidates.map(c => ({ rowId: c.rowId, label: c.label, reason: c.reason, detail: c.detail }));
  }, [result, customLabels, freshShiftIds]);

  // Listen for optimization results dispatched by the existing optimizer-route page
  // (or load from API results)
  useEffect(() => {
    const handler = (e: CustomEvent<ServiceProgramResult>) => {
      setResult(e.detail);
      setOriginalResult(cloneResult(e.detail));
      setHistory([]);
      historyIndexRef.current = -1;
      setHistoryIndex(-1);
      setActionLog([{
        id: ++actionIdRef.current,
        kind: "load",
        timestamp: Date.now(),
        description: "Scenario caricato dall'ottimizzatore",
      }]);
      setFreshShiftIds(new Set());
      setModifications([]);
      setSavedId(null);
      setDirty(false);
    };
    window.addEventListener("fucina:vehicle-result" as any, handler);
    return () => window.removeEventListener("fucina:vehicle-result" as any, handler);
  }, []);

  /* ── Load last scenario from API ── */
  const loadLatestScenario = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const base = getApiBase();
      const res = await fetch(`${base}/api/service-program/scenarios`);
      if (!res.ok) throw new Error("Errore caricamento scenari");
      const data = await res.json();
      if (data.length === 0) {
        setError("Nessuno scenario salvato. Esegui prima un'ottimizzazione dal tab Turni Macchina.");
        return;
      }
      // Load the latest scenario
      const latest = data[0];
      const detailRes = await fetch(`${base}/api/service-program/scenarios/${latest.id}`);
      if (!detailRes.ok) throw new Error("Errore caricamento dettaglio scenario");
      const detail = await detailRes.json();
      if (detail.result) {
        setResult(detail.result);
        setOriginalResult(cloneResult(detail.result));
        setHistory([]);
        historyIndexRef.current = -1;
        setHistoryIndex(-1);
        setActionLog([{
          id: ++actionIdRef.current,
          kind: "load",
          timestamp: Date.now(),
          description: `Scenario caricato: ${detail.name || "(senza nome)"}`,
        }]);
        setFreshShiftIds(new Set());
        setScenarioName(detail.name || "");
        setModifications([]);
        setSavedId(null);
        setDirty(false);
        toast.success("Scenario caricato", { description: detail.name });
      }
    } catch (err: any) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  /* ── Handle bar change (drag & drop) ──
   * Aggiorna sia il log delle modifiche, sia il `result.shifts` cos\u00ec il
   * gantt e il getSuggestions ricalcolano sui dati freschi (riassegnazione + shift orario).
   */
  const handleBarChange = useCallback((change: GanttChange, _allBars: GanttBar[]) => {
    if (change.fromRowId === change.toRowId && change.oldStartMin === change.newStartMin) return;
    // Il lucchetto: il Gantt già rifiuta il rilascio su una riga bloccata e non
    // fa trascinare le sue barre; qui la rete di sicurezza. Il result viene
    // riemesso tale e quale così le barre del Gantt tornano dov'erano.
    const bloccato = lockedInvolved([change.fromRowId, change.toRowId]);
    if (bloccato) {
      rifiutaPerLucchetto(bloccato);
      setResult(prev => (prev ? { ...prev } : prev));
      return;
    }

    setModifications(prev => [
      ...prev,
      {
        tripId: change.barId,
        fromVehicle: change.fromRowId,
        toVehicle: change.toRowId,
        oldStartMin: change.oldStartMin,
        newStartMin: change.newStartMin,
        oldEndMin: change.oldEndMin,
        newEndMin: change.newEndMin,
      },
    ]);
    setDirty(true);

    setResult(prev => {
      if (!prev) return prev;
      const minToTime = (m: number) => {
        const h = Math.floor(m / 60);
        const mm = m % 60;
        return `${String(h).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00`;
      };
      const deltaStart = change.newStartMin - change.oldStartMin;
      const deltaEnd = change.newEndMin - change.oldEndMin;

      // Trova entry sorgente per id (stesso ID che usiamo nelle bars: tripId per i trip)
      const fromIdx = prev.shifts.findIndex(s => s.vehicleId === change.fromRowId);
      const toIdx = prev.shifts.findIndex(s => s.vehicleId === change.toRowId);
      if (fromIdx < 0 || toIdx < 0) return prev;

      const fromShift = prev.shifts[fromIdx];
      const entryIdx = fromShift.trips.findIndex(
        t => t.type === "trip" && t.tripId === change.barId,
      );
      if (entryIdx < 0) return prev;
      const oldEntry = fromShift.trips[entryIdx] as ShiftTripEntry;
      if (oldEntry.type !== "trip") return prev;

      const newEntry: ShiftTripEntry = {
        ...oldEntry,
        departureMin: change.newStartMin,
        arrivalMin: change.newEndMin,
        departureTime: deltaStart !== 0 ? minToTime(change.newStartMin) : oldEntry.departureTime,
        arrivalTime: deltaEnd !== 0 ? minToTime(change.newEndMin) : oldEntry.arrivalTime,
      };

      const newShifts = prev.shifts.map(s => ({ ...s, trips: [...s.trips] }));
      // Rimuovi dalla sorgente
      newShifts[fromIdx].trips.splice(entryIdx, 1);
      // Inserisci nella destinazione (stessa shift se non riassegnata) ordinato per departureMin
      const targetTrips = newShifts[toIdx].trips;
      let insertAt = targetTrips.findIndex(t => t.departureMin > newEntry.departureMin);
      if (insertAt < 0) insertAt = targetTrips.length;
      targetTrips.splice(insertAt, 0, newEntry);

      // Aggiorna tripCount
      newShifts[fromIdx].tripCount = newShifts[fromIdx].trips.filter(t => t.type === "trip").length;
      newShifts[toIdx].tripCount = newShifts[toIdx].trips.filter(t => t.type === "trip").length;

      const newResult = { ...prev, shifts: newShifts };

      // History entry — descrizione human-friendly
      const reassigned = change.fromRowId !== change.toRowId;
      const shifted = deltaStart !== 0;
      let desc = "";
      if (reassigned && shifted) {
        desc = `Spostata corsa ${oldEntry.routeName} (${change.barId.slice(0, 12)}) da ${change.fromRowId} a ${change.toRowId}, ${deltaStart > 0 ? "+" : ""}${deltaStart}′`;
      } else if (reassigned) {
        desc = `Riassegnata corsa ${oldEntry.routeName} (${change.barId.slice(0, 12)}) da ${change.fromRowId} a ${change.toRowId}`;
      } else {
        desc = `Spostata corsa ${oldEntry.routeName} (${change.barId.slice(0, 12)}) di ${deltaStart > 0 ? "+" : ""}${deltaStart}′`;
      }
      // Auto-elimina turni macchina rimasti senza corse
      const { result: prunedResult, removed } = pruneEmptyShifts(newResult);
      const finalDesc = removed > 0
        ? `${desc} · ${removed} turn${removed === 1 ? "o vuoto eliminato" : "i vuoti eliminati"}`
        : desc;
      // Non chiamare pushHistory dentro setResult (cattura il risultato fresco)
      setTimeout(() => {
        pushHistory(prunedResult, "drag", finalDesc);
        if (removed > 0) {
          toast.info(`${removed} turn${removed === 1 ? "o macchina vuoto eliminato" : "i macchina vuoti eliminati"}`);
        }
      }, 0);

      return prunedResult;
    });
  }, [pushHistory, lockedInvolved, rifiutaPerLucchetto]);

  /* ── Apply Intermodal scenario: ricalcola i turni con i nuovi orari ──
   * Flusso:
   *  1. salva il `result` corrente come baseline
   *  2. estrae i tripTimeOverrides dai shifts modificati dall'analisi intermodale
   *  3. rilancia il CP-SAT con gli stessi parametri ma con orari override
   *  4. sostituisce il `result` con il nuovo + apre il diff dialog
   */
  const handleApplyIntermodalScenario = useCallback(async (modifiedShifts: VehicleShift[]) => {
    if (!result) return;
    const overrides = computeTripTimeOverrides(result.shifts, modifiedShifts);
    if (Object.keys(overrides).length === 0) {
      toast.info("Nessuna modifica oraria da applicare");
      return;
    }
    const calcolo = nuovoCalcolo();
    setReoptimizing(true);
    setReoptimizeError(null);
    const previousResult = result;
    try {
      const { date, routes } = rebuildOptimizeRequest(result);
      const base = getApiBase();
      const res = await fetch(`${base}/api/service-program/cpsat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          date,
          routes,
          tripTimeOverrides: overrides,
          timeLimit: 60,
          solverIntensity: "normal",
          ...(psProjectId ? { psProjectId } : {}),
        }),
        signal: calcolo.signal,
      });
      if (!res.ok) {
        const txt = await res.text().catch(() => "");
        throw new Error(`HTTP ${res.status} ${txt.slice(0, 200)}`);
      }
      const newResult = (await res.json()) as ServiceProgramResult;
      if (!newResult || !Array.isArray(newResult.shifts)) {
        throw new Error("Risposta solver non valida");
      }
      // Salva baseline + nuovo + calcola diff
      setBaselineResult(previousResult);
      setResult(newResult);
      setModifications([]);
      const diff = buildScheduleDiff(previousResult, newResult);
      setScheduleDiff(diff);
      setDiffOpen(true);
      pushHistory(
        newResult,
        "reoptimize",
        `Ri-ottimizzazione intermodale (${Object.keys(overrides).length} corse spostate)`,
        `Δveicoli ${diff.vehiclesAfter - diff.vehiclesBefore >= 0 ? "+" : ""}${diff.vehiclesAfter - diff.vehiclesBefore}`,
      );
      toast.success("Turni ri-ottimizzati con orari intermodali", {
        description: `${Object.keys(overrides).length} corse spostate · Δveicoli ${diff.vehiclesAfter - diff.vehiclesBefore >= 0 ? "+" : ""}${diff.vehiclesAfter - diff.vehiclesBefore}`,
      });
    } catch (err: any) {
      if (calcolo.signal.aborted) return;
      setReoptimizeError(err.message);
      toast.error("Errore ri-ottimizzazione", { description: err.message });
    } finally {
      fineCalcolo(calcolo);
    }
  }, [result, pushHistory]);

  /* ── Save scenario (chiamata dal SaveScenarioDialog con il nome scelto) ── */
  const handleSave = useCallback(async (name: string): Promise<boolean> => {
    if (!result) return false;
    const finalName = name.trim() || `Scenario ${new Date().toLocaleString("it-IT")}`;
    setSaving(true);
    try {
      const base = getApiBase();
      const res = await fetch(`${base}/api/service-program/scenarios`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: finalName,
          date: result.summary?.date || new Date().toISOString().slice(0, 10).replace(/-/g, ""),
          input: { modifications, customLabels },
          result,
          // aggancia lo scenario al progetto corrente: senza projectId sarebbe
          // orfano e invisibile nella dashboard dove veniamo riportati subito dopo.
          ...(projectIdFromUrl ? { projectId: projectIdFromUrl } : {}),
        }),
      });
      if (!res.ok) throw new Error("Errore salvataggio");
      const data = await res.json();
      setSavedId(data.id);
      setDirty(false);
      setScenarioName(finalName);
      toast.success("Scenario salvato!", { description: `${finalName} (id ${data.id})` });
      // ── Ritorno alla home del progetto dopo salvataggio turni macchina ──
      if (projectIdFromUrl) {
        setTimeout(() => navigate(`/fucina/${projectIdFromUrl}`), 400);
      }
      return true;
    } catch (err: any) {
      toast.error("Errore salvataggio", { description: err.message });
      return false;
    } finally {
      setSaving(false);
    }
  }, [result, modifications, customLabels, projectIdFromUrl]);

  /* ── Sovrascrivi scenario corrente (PUT). Prima fa prune turni vuoti e
   * rigenera i trasferimenti a vuoto mancanti tra corse in capolinea diversi. ── */
  const handleOverwriteSave = useCallback(async () => {
    if (!result || savedId == null) return;
    setOverwriteSaving(true);
    try {
      // 1. prune
      const { result: pruned, removed } = pruneEmptyShifts(result);
      // 2. regenerate missing deadheads
      const { result: regenerated, added } = regenerateMissingDeadheads(pruned);
      const finalResult = regenerated;
      // 3. PUT
      const base = getApiBase();
      const res = await fetch(`${base}/api/service-program/scenarios/${savedId}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: scenarioName || undefined,
          input: { modifications, customLabels, depotMovementOverrides },
          result: finalResult,
        }),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => null);
        throw new Error(j?.error ?? `HTTP ${res.status}`);
      }
      /* il roster usa i suoi turni guida: il server ha creato una versione nuova
         (PR 3.6). Da qui si lavora su quella; i turni guida restano sulla vecchia. */
      const esito = await res.json().catch(() => ({} as any));
      const nuovaVersione = esito?.id && esito.versionedFrom && esito.id !== savedId;
      if (nuovaVersione) setSavedId(esito.id);
      // 4. update local state
      setResult(finalResult);
      setDirty(false);
      if (removed > 0 || added > 0) {
        const parts: string[] = [];
        if (removed > 0) parts.push(`${removed} turn${removed === 1 ? "o vuoto eliminato" : "i vuoti eliminati"}`);
        if (added > 0) parts.push(`${added} vuot${added === 1 ? "o" : "i"} generat${added === 1 ? "o" : "i"}`);
        pushHistory(finalResult, "deadhead", `Salvataggio · ${parts.join(", ")}`);
      }
      if (nuovaVersione) {
        toast.success(`Creata la versione ${esito.version ?? "nuova"} dei turni macchina`, {
          description: "I turni guida di questo scenario sono nel roster: restano sulla versione di prima. Calcola i turni guida sulla nuova.",
        });
      } else {
        toast.success("Scenario sovrascritto", {
          description: added > 0
            ? `${added} trasferiment${added === 1 ? "o a vuoto generato" : "i a vuoto generati"} automaticamente`
            : "Modifiche salvate sul file",
        });
      }
      // ── Ritorno alla home del progetto anche dopo la sovrascrittura ──
      if (projectIdFromUrl) {
        setTimeout(() => navigate(`/fucina/${projectIdFromUrl}`), 400);
      }
    } catch (err: any) {
      toast.error("Errore sovrascrittura", { description: err.message });
    } finally {
      setOverwriteSaving(false);
    }
  }, [result, savedId, scenarioName, modifications, customLabels, depotMovementOverrides, pushHistory]);

  /* ── Re-lancia il solver CP-SAT sullo scenario modificato. Usa le linee
   * dei turni correnti come input (mantenendo i tipi veicolo richiesti). ── */
  const handleReoptimize = useCallback(async (feedIdOverride?: string) => {
    if (!result) return;
    // Il lucchetto: i turni bloccati partono come vincoli duri (stesse corse,
    // stesso ordine, stessa matricola); il solver ricalcola solo il resto.
    const bloccati = result.shifts.filter(s => s.locked);
    const lockedChains = bloccati
      .map(s => ({
        vehicleId: s.vehicleId,
        tripIds: s.trips.filter(t => t.type === "trip").map(t => String(t.tripId)),
      }))
      .filter(c => c.tripIds.length > 0);
    const nomi = bloccati.map(s => customLabels[s.vehicleId] ?? s.vehicleId);
    const avviso = lockedChains.length
      ? `${lockedChains.length} turn${lockedChains.length === 1 ? "o bloccato" : "i bloccati"} ` +
        `(${nomi.slice(0, 6).join(", ")}${nomi.length > 6 ? ", …" : ""}) ` +
        `${lockedChains.length === 1 ? "sarà mantenuto" : "saranno mantenuti"} così com'è: stesse corse, stesso ordine. ` +
        "Gli altri turni saranno ricalcolati da zero e le modifiche manuali non bloccate sostituite dal nuovo risultato."
      : "I turni saranno ricalcolati da zero in base alle corse e ai vincoli attuali. " +
        "Le modifiche manuali fatte ai turni macchina saranno sostituite dal nuovo risultato. " +
        "Per conservarne qualcuna, prima blocca il turno col lucchetto sulla riga.";
    if (!window.confirm(`Rilanciare l'ottimizzatore sullo scenario corrente?\n\n${avviso}`)) return;
    const previousResult = result;
    const calcolo = nuovoCalcolo();
    setReoptimizing(true);
    setReoptimizeError(null);
    try {
      const { date, routes } = rebuildOptimizeRequest(result);
      const base = getApiBase();
      const res = await fetch(`${base}/api/service-program/cpsat`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          date, routes,
          timeLimit: 60,
          solverIntensity: "normal",
          ...(psProjectId ? { psProjectId } : {}),
          ...(lockedChains.length ? { lockedChains } : {}),
          // il pacchetto dati di QUESTO progetto (o quello appena sincronizzato)
          ...((feedIdOverride || projectFeedId) ? { feedId: feedIdOverride || projectFeedId } : {}),
        }),
        signal: calcolo.signal,
      });
      if (!res.ok) {
        // 422 = un turno bloccato che il modello non può rispettare: il
        // messaggio del solver è già scritto per l'operatore, va mostrato com'è.
        const txt = await res.text().catch(() => "");
        let parlante = "";
        try { parlante = String(JSON.parse(txt)?.error ?? ""); } catch { /* non JSON */ }
        throw new Error(parlante || `HTTP ${res.status} ${txt.slice(0, 200)}`);
      }
      const newResult = (await res.json()) as ServiceProgramResult;
      if (!newResult || !Array.isArray(newResult.shifts)) {
        throw new Error("Risposta solver non valida");
      }
      // Il solver rimanda i turni bloccati con `locked: true` e la loro
      // matricola; se un turno bloccato mancasse, non è un risultato accettabile.
      const tornati = new Set(newResult.shifts.filter(s => s.locked).map(s => s.vehicleId));
      const persi = lockedChains.filter(c => !tornati.has(c.vehicleId)).map(c => c.vehicleId);
      if (persi.length) {
        throw new Error(`Il solver non ha restituito ${persi.length} turn${persi.length === 1 ? "o bloccato" : "i bloccati"} (${persi.join(", ")}): risultato scartato.`);
      }
      setBaselineResult(previousResult);
      setResult(newResult);
      setModifications([]);
      const diff = buildScheduleDiff(previousResult, newResult);
      setScheduleDiff(diff);
      setDiffOpen(true);
      pushHistory(
        newResult, "reoptimize",
        `Ri-ottimizzazione manuale (${routes.length} linee, ${newResult.shifts.length} veicoli)`,
        `Δveicoli ${diff.vehiclesAfter - diff.vehiclesBefore >= 0 ? "+" : ""}${diff.vehiclesAfter - diff.vehiclesBefore}`,
      );
      toast.success("Ottimizzatore rilanciato", {
        description: `${newResult.shifts.length} veicoli · Δ ${diff.vehiclesAfter - diff.vehiclesBefore >= 0 ? "+" : ""}${diff.vehiclesAfter - diff.vehiclesBefore}`
          + (lockedChains.length ? ` · 🔒 ${lockedChains.length} mantenut${lockedChains.length === 1 ? "o" : "i"}` : ""),
      });
    } catch (err: any) {
      if (calcolo.signal.aborted) return;
      setReoptimizeError(err.message);
      toast.error("Errore ri-ottimizzazione", { description: err.message, duration: 12000 });
    } finally {
      fineCalcolo(calcolo);
    }
  }, [result, pushHistory, customLabels, psProjectId, projectFeedId]);

  /* ── Il ciclo chiuso, il rimedio in un gesto: se il pacchetto dati del
   * progetto è più vecchio dell'ultima modifica in Planning, prima lo
   * sincronizza (altrimenti il solver ricalcolerebbe sul quadro vecchio),
   * poi ri-ottimizza sul feed nuovo. I turni bloccati restano. ── */
  const riallinea = useCallback(async () => {
    if (!projectIdFromUrl || !quadroProgetto?.feedSuperato) {
      await handleReoptimize();
      return;
    }
    setRiallineo(true);
    try {
      const r = await syncProjectFromPs(projectIdFromUrl);
      setProjectFeedId(r.feedId);
      toast.success("Pacchetto dati sincronizzato da Planning Studio", {
        description: `${r.counts.routes} linee · ${r.counts.trips} corse`,
      });
      await handleReoptimize(r.feedId);
    } catch (e: any) {
      toast.error("Sincronizzazione fallita", { description: e?.message });
    } finally {
      setRiallineo(false);
    }
  }, [projectIdFromUrl, quadroProgetto, handleReoptimize]);

  /* ── Load scenario specifico dalla lista ── */
  const handleLoadScenario = useCallback((id: number, name: string, loaded: ServiceProgramResult) => {
    setResult(loaded);
    setOriginalResult(cloneResult(loaded));
    setHistory([]);
    historyIndexRef.current = -1;
    setHistoryIndex(-1);
    setActionLog([{
      id: ++actionIdRef.current,
      kind: "load",
      timestamp: Date.now(),
      description: `Scenario caricato: ${name}`,
    }]);
    setScenarioName(name);
    setSavedId(id);
    setDirty(false);
    setModifications([]);
    setBaselineResult(null);
    setScheduleDiff(null);
  }, []);

  /* ── Stampa scenario ── */
  const handlePrint = useCallback(() => {
    if (!result) return;
    exportScenarioToPrint(result, {
      scenarioName: scenarioName || undefined,
      customLabels,
      columnsPerPage: 3,
      orientation: "landscape",
    });
  }, [result, scenarioName, customLabels]);

  /* ── Empty state ── */
  if (!result && !loading) {
    return (
      <div className="flex flex-col items-center justify-center h-[60vh] gap-6 px-4">
        <motion.div
          initial={{ opacity: 0, scale: 0.9 }}
          animate={{ opacity: 1, scale: 1 }}
          transition={{ duration: 0.5 }}
          className="text-center space-y-4"
        >
          <div className="relative inline-flex">
            <Flame className="w-16 h-16 text-orange-400/60" />
            <div className="absolute inset-0 blur-2xl bg-orange-400/20 rounded-full pointer-events-none" />
          </div>
          <div>
            <h2 className="text-xl font-display font-bold text-foreground mb-1">
              Workspace Turni Macchina
            </h2>
            <p className="text-sm text-muted-foreground max-w-md mx-auto">
              Carica uno scenario ottimizzato per iniziare a lavorare.
              Potrai spostare le corse tra i turni macchina con il drag & drop
              e salvare il risultato.
            </p>
          </div>

          {error && (
            <div className="bg-red-500/10 border border-red-500/30 rounded-lg px-4 py-2 text-sm text-red-400 max-w-md">
              {error}
            </div>
          )}

          <div className="flex items-center gap-3 justify-center">
            <Button
              onClick={loadLatestScenario}
              disabled={loading}
              className="bg-orange-500 hover:bg-orange-600 text-white"
            >
              {loading ? <Loader2 className="w-4 h-4 animate-spin mr-2" /> : <Download className="w-4 h-4 mr-2" />}
              Carica ultimo scenario
            </Button>
            <Button
              variant="outline"
              onClick={() => setLoadDialogOpen(true)}
              disabled={loading}
              className="border-orange-500/40 text-orange-300 hover:bg-orange-500/10"
            >
              <FolderOpen className="w-4 h-4 mr-2" />
              Sfoglia scenari salvati…
            </Button>
          </div>

          <div className="flex items-center gap-2 text-[10px] text-muted-foreground/60 justify-center">
            <Info className="w-3 h-3" />
            <span>Oppure esegui un'ottimizzazione CP-SAT dal tab Turni Macchina</span>
          </div>
        </motion.div>
        <LoadScenarioDialog
          open={loadDialogOpen}
          onClose={() => setLoadDialogOpen(false)}
          onLoad={handleLoadScenario}
        />
      </div>
    );
  }

  /* ── Loading ── */
  if (loading) {
    return (
      <div className="flex items-center justify-center h-[60vh] gap-3 text-muted-foreground">
        <div className="w-5 h-5 border-2 border-orange-400 border-t-transparent rounded-full animate-spin" />
        <p className="text-sm">Caricamento scenario…</p>
      </div>
    );
  }

  if (!result) return null;

  const summary = result.summary;
  const hasModifications = modifications.length > 0;

  return (
    <div className="h-full flex flex-col overflow-y-auto">
      {/* ── Summary stats ── */}
      <div className="px-4 pt-3 pb-2 border-b border-border/20 shrink-0">
        <div className="flex items-center justify-between mb-2 flex-wrap gap-2">
          <div className="flex items-center gap-3 flex-wrap">
            <StatCard
              icon={<Truck className="w-3 h-3" />}
              label="Veicoli"
              value={String(summary?.totalVehicles ?? result.shifts.length)}
              sub={summary?.byType ? Object.entries(summary.byType).map(([k, v]) => `${v} ${k}`).join(" · ") : undefined}
              color="#3b82f6"
            />
            <StatCard
              icon={<Route className="w-3 h-3" />}
              label="Corse"
              value={String(summary?.totalTrips ?? result.shifts.reduce((s, v) => s + v.tripCount, 0))}
              color="#22c55e"
            />
            <StatCard
              icon={<Clock className="w-3 h-3" />}
              label="Ore servizio"
              value={summary?.totalServiceHours?.toFixed(1) ?? "—"}
              color="#f59e0b"
            />
            <StatCard
              icon={<Fuel className="w-3 h-3" />}
              label="Km vuoto"
              value={summary?.totalDeadheadKm?.toFixed(0) ?? "—"}
              sub={summary?.efficiency ? `Eff. ${(summary.efficiency > 1 ? summary.efficiency : summary.efficiency * 100).toFixed(0)}%` : undefined /* il server la dà in percento, il ricalcolo dopo una modifica come frazione */}
              color="#ef4444"
            />
          </div>

          {/* ── Toolbar: 1 salvataggio · 2 modifica · 3 cronologia · 4 analisi/stampa ── */}
          <div className="flex items-center gap-2 flex-wrap">
            {/* Salva (overwrite): visibile solo se lo scenario è già stato salvato.
             * Auto-elimina turni vuoti e genera trasferimenti a vuoto mancanti. */}
            {savedId != null && (
              <SeScrive>
                <Button
                  size="sm"
                  onClick={handleOverwriteSave}
                  disabled={overwriteSaving || !result}
                  className={`text-white h-8 text-[11px] ${dirty ? "bg-emerald-600 hover:bg-emerald-700" : "bg-emerald-600/50 hover:bg-emerald-700/60"}`}
                  title="Sovrascrivi il file dello scenario corrente, eliminando i turni vuoti e generando i trasferimenti a vuoto mancanti"
                >
                  {overwriteSaving
                    ? <Loader2 className="w-3.5 h-3.5 animate-spin mr-1" />
                    : <Save className="w-3.5 h-3.5 mr-1" />}
                  {dirty ? "Salva ●" : "Salva"}
                </Button>
              </SeScrive>
            )}

            <SeScrive>
              <Button
                size="sm"
                onClick={() => setSaveDialogOpen(true)}
                disabled={saving || !result}
                title={savedId
                  ? "Crea un nuovo scenario separato (variante) senza toccare quello corrente"
                  : "Salva questo scenario di turni macchina con un nome"}
                className={savedId
                  ? "bg-green-600/70 hover:bg-green-700 text-white"
                  : "bg-orange-500 hover:bg-orange-600 text-white"
                }
              >
                {saving ? (
                  <Loader2 className="w-3.5 h-3.5 animate-spin mr-1" />
                ) : savedId ? (
                  <CheckCircle2 className="w-3.5 h-3.5 mr-1" />
                ) : (
                  <Save className="w-3.5 h-3.5 mr-1" />
                )}
                {savedId ? "Salva come nuovo…" : "Salva con nome…"}
              </Button>
            </SeScrive>
            <div className="w-px h-6 bg-border/40" />
            {hasModifications && (
              <motion.div
                initial={{ opacity: 0, scale: 0.9 }}
                animate={{ opacity: 1, scale: 1 }}
                className="flex items-center gap-1.5 bg-amber-500/10 border border-amber-500/20 rounded-lg px-2.5 py-1.5"
              >
                <div className="w-2 h-2 bg-amber-400 rounded-full animate-pulse" />
                <span className="text-[10px] text-amber-400 font-medium">
                  {modifications.length} modific{modifications.length === 1 ? "a" : "he"}
                </span>
              </motion.div>
            )}

            {result && result.shifts.length > 0 && (
              <IntermodalAdvisor
                shifts={result.shifts}
                date={summary?.date}
                psProjectId={psProjectId}
                feedId={projectFeedId}
                onApplyScenario={handleApplyIntermodalScenario}
              />
            )}

            {/* Pulsante riapri diff (visibile solo se è stata fatta una re-ottimizzazione) */}
            {scheduleDiff && (
              <Button
                size="sm"
                variant="outline"
                onClick={() => setDiffOpen(true)}
                className="border-cyan-500/40 text-cyan-300 hover:bg-cyan-500/10 h-8 text-[11px]"
                title="Riapri il confronto turni baseline vs post-Intermodale"
              >
                <BarChart3 className="w-3.5 h-3.5 mr-1" />
                Diff turni
              </Button>
            )}

            {/* ── Undo / Redo / History / Reset ── */}
            <div className="flex items-center gap-0.5 bg-muted/20 rounded-lg border border-border/30 px-1 h-8">
              <button
                onClick={undo}
                disabled={!canUndo}
                title="Annulla (⌘Z)"
                className="p-1.5 rounded hover:bg-muted/40 disabled:opacity-30 disabled:cursor-not-allowed text-muted-foreground hover:text-foreground"
              >
                <Undo2 className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={redo}
                disabled={!canRedo}
                title="Ripristina (⌘⇧Z)"
                className="p-1.5 rounded hover:bg-muted/40 disabled:opacity-30 disabled:cursor-not-allowed text-muted-foreground hover:text-foreground"
              >
                <Redo2 className="w-3.5 h-3.5" />
              </button>
              <button
                onClick={() => setWwOpen(o => !o)}
                title="Finestra di lavoro: trascina turni interi, spacchetta e rimpacchetta"
                className={`px-2 py-1.5 rounded hover:bg-muted/40 text-[10px] font-semibold ${wwOpen ? "text-purple-300 bg-purple-500/10" : "text-muted-foreground hover:text-foreground"}`}
              >
                🪟 Finestra di lavoro{wwShiftIds.length > 0 ? ` (${wwShiftIds.length})` : ""}
              </button>
              <button
                onClick={() => setHistoryPanelOpen(p => !p)}
                title="Mostra/nascondi cronologia azioni"
                className={`p-1.5 rounded hover:bg-muted/40 ${historyPanelOpen ? "text-orange-400 bg-orange-500/10" : "text-muted-foreground hover:text-foreground"}`}
              >
                <History className="w-3.5 h-3.5" />
                {actionLog.length > 0 && (
                  <span className="text-[8px] font-mono ml-0.5">{actionLog.length}</span>
                )}
              </button>
              <button
                onClick={resetToOriginal}
                disabled={!originalResult || history.length === 0}
                title="Reset completo allo stato iniziale"
                className="p-1.5 rounded hover:bg-red-500/20 hover:text-red-300 disabled:opacity-30 disabled:cursor-not-allowed text-muted-foreground"
              >
                <Home className="w-3.5 h-3.5" />
              </button>
            </div>

            {/* Gestione trasferimenti a vuoto */}
            <Button
              size="sm"
              variant="outline"
              onClick={() => setDeadheadDialogOpen(true)}
              disabled={!result}
              className="border-amber-500/40 text-amber-300 hover:bg-amber-500/10 h-8 text-[11px]"
              title="Inserisci, modifica o elimina trasferimenti a vuoto"
            >
              <Wind className="w-3.5 h-3.5 mr-1" />
              Vuoti
            </Button>


            {/* Stampa scenario */}
            <Button
              size="sm"
              variant="outline"
              onClick={handlePrint}
              disabled={!result}
              className="border-blue-500/40 text-blue-300 hover:bg-blue-500/10 h-8 text-[11px]"
              title="Esporta lo scenario come stampa (un turno per colonna)"
            >
              <Printer className="w-3.5 h-3.5 mr-1" />
              Stampa
            </Button>

            {/* Relazione di processo: dossier + documento completo per gli stakeholder */}
            <Button
              size="sm"
              variant="outline"
              onClick={() => setReportDialogOpen(true)}
              disabled={!savedId || reportBusy}
              className="border-cyan-500/40 text-cyan-300 hover:bg-cyan-500/10 h-8 text-[11px]"
              title={savedId ? "Genera la relazione completa (pianificazione → turni macchina → turni guida → costi)" : "Salva prima lo scenario"}
            >
              <FileText className="w-3.5 h-3.5 mr-1" />
              {reportBusy ? "Relazione…" : "Relazione"}
            </Button>

            {scenarioName && (
              <span className="text-[10px] text-muted-foreground/70 max-w-[160px] truncate" title={scenarioName}>
                {scenarioName}
              </span>
            )}

            {/* Il lucchetto: quanti turni il solver manterrà com'è */}
            {lockedShiftIds.size > 0 && (
              <Badge
                variant="outline"
                className="h-6 text-[10px] border-amber-500/40 text-amber-300 bg-amber-500/10"
                title={`Turni bloccati: ${[...lockedShiftIds].map(id => customLabels[id] ?? id).join(", ")}. Ri-ottimizza li mantiene com'è.`}
              >
                🔒 {lockedShiftIds.size} bloccat{lockedShiftIds.size === 1 ? "o" : "i"}
              </Badge>
            )}
            {/* Ri-ottimizza CP-SAT sullo scenario corrente */}
            <SeScrive>
              <Button
                size="sm"
                variant="outline"
                onClick={() => { void handleReoptimize(); }}
                disabled={!result || reoptimizing}
                className="border-purple-500/40 text-purple-300 hover:bg-purple-500/10 h-8 text-[11px]"
                title={lockedShiftIds.size > 0
                  ? `Rilancia il solver CP-SAT mantenendo ${lockedShiftIds.size} turn${lockedShiftIds.size === 1 ? "o bloccato" : "i bloccati"} così com'è`
                  : "Rilancia il solver CP-SAT sulle linee dello scenario corrente. Blocca un turno col lucchetto sulla riga per conservarlo"}
              >
                {reoptimizing
                  ? <Loader2 className="w-3.5 h-3.5 animate-spin mr-1" />
                  : <Play className="w-3.5 h-3.5 mr-1" />}
                Ri-ottimizza
              </Button>
            </SeScrive>

          </div>
        </div>
      </div>

      {/* ── Interactive Gantt workspace ── */}
      <div className="flex-1 overflow-y-auto px-4 py-3">
        <div className="h-full flex flex-col">
          <div className="flex items-center gap-2 mb-1.5">
            <h3 className="text-xs font-semibold text-muted-foreground">
              Turni Macchina — Trascina o clicca una corsa per i suggerimenti · Doppio click sul nome per rinominare · Alt/Ctrl/Cmd + rotella per zoom
            </h3>
            {result.solver && (
              <Badge variant="outline" className="text-[9px] border-orange-500/30 text-orange-400">
                {result.solver.toUpperCase()}
              </Badge>
            )}
          </div>

          <div className="mb-2 flex items-center gap-2 flex-wrap text-[10px]">
            <span className="inline-flex items-center gap-1 rounded border border-amber-400/50 bg-amber-500/20 px-2 py-0.5 text-amber-200">
              ↝ Trasferimento a vuoto
            </span>
            <span className="inline-flex items-center gap-1 rounded border border-amber-500/70 bg-amber-500/30 px-2 py-0.5 text-amber-100">
              🏠 Sosta deposito
            </span>
            <span className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/15 px-2 py-0.5 text-emerald-200">
              🏁/🏠 Movimenti deposito sintetici
            </span>
          </div>

          {wwOpen && (
            <div className="mb-2 shrink-0">
              <WorkWindowPanel
                shifts={wwShifts}
                selected={wwSelected}
                onToggleSelect={(id) => setWwSelected(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; })}
                onSelectMany={(ids, additive) => setWwSelected(prev => additive ? new Set([...prev, ...ids]) : new Set(ids))}
                onToggleSelectAll={(shiftId) => {
                  const sh = wwShifts.find(s => s.id === shiftId); if (!sh) return;
                  const tripIds = sh.activities.filter(a => a.isTrip).map(a => a.id);
                  setWwSelected(prev => {
                    const n = new Set(prev);
                    const all = tripIds.every(id => n.has(id));
                    tripIds.forEach(id => { if (all) n.delete(id); else n.add(id); });
                    return n;
                  });
                }}
                onDropShift={wwDrop}
                onRemoveShift={(id) => {
                  setWwShiftIds(ids => ids.filter(x => x !== id));
                  setWwUnpacked(prev => { const n = new Set(prev); n.delete(id); return n; });
                  setWwClosedIds(prev => prev.filter(x => x !== id));
                }}
                loose={wwPool.map((p, i) => ({
                  id: String(p.entry.tripId),
                  isTrip: true,
                  kindLabel: p.entry.routeName || "Corsa",
                  kindColor: p.importedFrom ? "#fb7185" : ((routeColorMap as any)[p.entry.routeId] ?? "#38bdf8"),
                  timeLabel: `${wwFmt(p.entry.departureMin)}→${wwFmt(p.entry.arrivalMin)}`,
                  desc: `${p.entry.firstStopName ?? ""} → ${p.entry.lastStopName ?? ""}${p.udpName ? ` · da ${p.udpName}` : ""}`,
                  startMin: p.entry.departureMin, endMin: p.entry.arrivalMin,
                  fromName: p.entry.firstStopName ?? undefined, toName: p.entry.lastStopName ?? undefined,
                  vehicleLabel: (p.entry as any).requiredVehicle || (p.entry as any).vehicleType || undefined,
                }))}
                onReorderLoose={(from, to) => setWwPool(prev => {
                  const n = [...prev]; const [m] = n.splice(from, 1); n.splice(to, 0, m); return n;
                })}
                onImport={wwImport}
                busy={wwImportBusy}
                onUnpack={(id) => wwDissolve([id])}
                onUnpackAll={() => wwDissolve(wwShiftIds)}
                onRepack={() => wwRepack()}
                onRepackIds={(ids) => wwRepack(ids)}
                onPreviewIds={wwPreviewIds}
                onVerifyShift={wwVerifyShift}
                onMoveTrips={wwMoveTrips}
                onSuggest={(tripId) => wwSuggestFor(tripId)}
                onPrintShift={wwPrintShift}
                onSwapTrips={wwSwapTrips}
                available={wwAvailable}
                coverage={wwCoverage}
                closedIds={wwClosedIds}
                onReopenShift={(id) => setWwClosedIds(prev => prev.filter(x => x !== id))}
                onUndo={undo}
                canUndo={historyIndex >= 0}
                storageKey={`ww-pos:tm:${initialSavedId ?? "live"}`}
                onClose={() => setWwOpen(false)}
                accent="amber"
              />
              {/* "Dove la metto?" (TM): turni che accettano la corsa scoperta */}
              {wwSuggest && (
                <div className="fixed inset-0 z-[60] bg-black/60 flex items-center justify-center p-4" onClick={() => setWwSuggest(null)}>
                  <div className="w-full max-w-sm rounded-xl border border-amber-500/30 bg-zinc-950 p-4 space-y-2.5" onClick={(e) => e.stopPropagation()}>
                    <p className="text-sm font-bold text-amber-300">🎯 Dove la metto?</p>
                    {wwSuggest.results.length === 0 ? (
                      <p className="text-xs text-zinc-400">Nessun turno macchina può accoglierla senza conflitti di orario o di tipologia mezzo: componi un turno nuovo (Rimpacchetta) o rivedi le composizioni.</p>
                    ) : (
                      <>
                        <p className="text-[11px] text-zinc-400">{wwSuggest.results.length} turn{wwSuggest.results.length === 1 ? "o accetta" : "i accettano"} la corsa <b>senza conflitti</b>:</p>
                        <div className="space-y-1 max-h-56 overflow-y-auto">
                          {wwSuggest.results.map(rr => (
                            <div key={rr.shiftId} className="flex items-center gap-2 px-2 py-1.5 rounded-lg border border-zinc-800 text-xs">
                              <span className="font-bold text-zinc-100">{customLabels[rr.shiftId] ?? rr.shiftId}</span>
                              <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-semibold">{rr.type}</span>
                              {rr.note && <span className="text-[10px] text-zinc-500 truncate">{rr.note}</span>}
                              <button onClick={() => { wwMoveTrips([wwSuggest.tripId], rr.shiftId); setWwSuggest(null); }}
                                className="ml-auto shrink-0 text-[10px] font-semibold px-2 py-0.5 rounded border border-amber-500/50 bg-amber-500/15 text-amber-200 hover:bg-amber-500/25">
                                Inserisci
                              </button>
                            </div>
                          ))}
                        </div>
                      </>
                    )}
                    <div className="flex justify-end pt-1">
                      <button onClick={() => setWwSuggest(null)}
                        className="px-3 py-1.5 rounded-lg border border-zinc-700 text-zinc-400 text-xs hover:text-zinc-200">Chiudi</button>
                    </div>
                  </div>
                </div>
              )}
              {/* Verifica puntuale turno macchina: tipologia mezzo + vincoli */}
              {wwVerify && (
                <div className="fixed inset-0 z-[60] bg-black/60 flex items-center justify-center p-4" onClick={() => setWwVerify(null)}>
                  <div className="w-full max-w-sm rounded-xl border border-emerald-500/30 bg-zinc-950 p-4 space-y-2.5" onClick={(e) => e.stopPropagation()}>
                    <p className="text-sm font-bold text-emerald-300">🚌 Verifica turno macchina · {customLabels[wwVerify.shiftId] ?? wwVerify.shiftId}</p>
                    <div className="flex items-center gap-2 text-xs">
                      <span className="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-semibold">{wwVerify.type}</span>
                    </div>
                    <div className="space-y-1">
                      {wwVerify.checks.map((c, i) => (
                        <div key={i} className="flex items-center gap-2 text-[11px]">
                          <span className={c.ok ? "text-emerald-400" : "text-rose-400"}>{c.ok ? "✔" : "✘"}</span>
                          <span className="text-zinc-300">{c.label}</span>
                        </div>
                      ))}
                      {wwVerify.violations.length > 0 && (
                        <div className="mt-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 p-2 space-y-0.5">
                          {wwVerify.violations.map((v, i) => (
                            <p key={i} className="text-[10px] text-rose-300">• {v}</p>
                          ))}
                        </div>
                      )}
                      {wwVerify.violations.length === 0 && (
                        <p className="text-[11px] text-emerald-400 font-semibold">Turno macchina senza conflitti ✔</p>
                      )}
                    </div>
                    <div className="flex justify-end pt-1">
                      <button onClick={() => setWwVerify(null)}
                        className="px-3 py-1.5 rounded-lg border border-zinc-700 text-zinc-300 text-xs hover:text-zinc-100">Chiudi</button>
                    </div>
                  </div>
                </div>
              )}
            </div>
          )}
          {/* Il ciclo chiuso: il quadro orario è cambiato dopo il calcolo di questi turni */}
          {quadro?.superato && (
            <div className="mx-4 mt-2 mb-1 rounded-lg border border-orange-500/40 bg-orange-500/10 px-3 py-2 flex items-start gap-2 text-[11px]">
              <AlertTriangle className="w-4 h-4 text-orange-400 shrink-0 mt-0.5" />
              <div className="flex-1 min-w-0 leading-relaxed">
                <span className="font-semibold text-orange-200">Il quadro orario è cambiato dopo il calcolo di questi turni</span>
                <span className="text-orange-300/80">
                  {" — "}{quadro.riassunto || "modifiche al quadro"}
                  {quadro.ultimaModificaIl ? `, ultima ${new Date(quadro.ultimaModificaIl).toLocaleString("it-IT", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}` : ""}.{" "}
                  {quadroProgetto?.feedSuperato
                    ? "Il pacchetto dati del progetto è ancora quello vecchio: sincronizza da Planning Studio e ri-ottimizza."
                    : "Ri-ottimizza per riallineare i turni."}
                  {lockedShiftIds.size > 0
                    ? ` I ${lockedShiftIds.size} turni bloccati restano com'è.`
                    : " I turni bloccati col lucchetto restano com'è."}
                </span>
              </div>
              <SeScrive>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={riallineo || reoptimizing || !result}
                  onClick={() => { void riallinea(); }}
                  className="border-orange-500/50 text-orange-200 hover:bg-orange-500/15 h-7 text-[11px] shrink-0"
                >
                  {riallineo ? <Loader2 className="w-3.5 h-3.5 animate-spin mr-1" /> : <RefreshCw className="w-3.5 h-3.5 mr-1" />}
                  {quadroProgetto?.feedSuperato ? "Sincronizza e ri-ottimizza" : "Ri-ottimizza"}
                </Button>
              </SeScrive>
            </div>
          )}
          <div className="flex-1 min-h-0">
            <InteractiveGantt
              rows={ganttRows}
              bars={ganttBars}
              rowsDraggable={wwOpen}
              onBarChange={handleBarChange}
              onRowRename={handleRowRename}
              onRowLockToggle={toggleShiftLock}
              getSuggestions={getSuggestions}
              onBarClick={handleBarClick}
              onBarContextMenu={handleBarContextMenu}
              selectedBarId={selectedBarId}
              onSelectedBarIdChange={setSelectedBarId}
              onDeleteSelectedBar={handleDeleteSelectedBar}
              onEditSelectedBar={handleEditSelectedBar}
              onInsertDeadheadFromTrip={(bar, mode, anchor) => {
                openInlineInsertFromTrip(bar, mode, anchor);
              }}
              minHour={4}
              maxHour={26}
              snapMin={5}
              rowHeight={32}
              labelWidth={160}
              editable={true}
            />
          </div>
        </div>
      </div>

      {/* ── History panel (toggleable) ── */}
      <AnimatePresence>
        {historyPanelOpen && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            className="border-t border-border/20 px-4 py-2 bg-muted/10 overflow-hidden"
          >
            <div className="flex items-center justify-between mb-1.5">
              <div className="flex items-center gap-2">
                <History className="w-3.5 h-3.5 text-orange-400" />
                <span className="text-[11px] text-foreground font-semibold">
                  Cronologia azioni · {actionLog.length} eventi · posizione {historyIndex + 1}/{history.length}
                </span>
              </div>
              <button
                onClick={() => setHistoryPanelOpen(false)}
                className="text-[10px] text-muted-foreground hover:text-foreground"
              >
                Chiudi
              </button>
            </div>
            <div className="max-h-32 overflow-y-auto space-y-0.5 pr-2">
              {actionLog.length === 0 ? (
                <div className="text-[10px] text-muted-foreground/70 italic py-2 text-center">
                  Nessuna azione registrata. Trascina una corsa o rinomina un turno per iniziare.
                </div>
              ) : (
                [...actionLog].reverse().map((a, i) => {
                  const time = new Date(a.timestamp).toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
                  // Trova frame corrispondente per "jump to"
                  const frameIdx = history.findIndex(h => h.action.id === a.id);
                  const isCurrent = frameIdx === historyIndex;
                  const kindColor: Record<ActionKind, string> = {
                    drag: "text-amber-400",
                    rename: "text-cyan-400",
                    load: "text-green-400",
                    reoptimize: "text-purple-400",
                    revert_baseline: "text-red-400",
                    reset: "text-red-500",
                    undo: "text-muted-foreground",
                    redo: "text-muted-foreground",
                    deadhead: "text-amber-300",
                    lock: "text-amber-400",
                  };
                  return (
                    <div
                      key={a.id}
                      className={`flex items-center gap-2 text-[10px] px-1.5 py-0.5 rounded ${isCurrent ? "bg-orange-500/10 border-l-2 border-orange-400" : "hover:bg-muted/30"}`}
                    >
                      <span className="font-mono text-muted-foreground/60 w-16 shrink-0">{time}</span>
                      <span className={`uppercase font-semibold w-16 shrink-0 ${kindColor[a.kind]}`}>{a.kind}</span>
                      <span className="text-foreground/90 flex-1 truncate" title={a.description}>{a.description}</span>
                      {a.detail && <span className="text-muted-foreground/70 text-[9px] truncate max-w-[140px]" title={a.detail}>{a.detail}</span>}
                      {frameIdx >= 0 && !isCurrent && (
                        <button
                          onClick={() => {
                            const target = history[frameIdx];
                            setResult(cloneResult(target.result));
                            setCustomLabels({ ...target.customLabels });
                            historyIndexRef.current = frameIdx;
                            setHistoryIndex(frameIdx);
                            toast.info("Tornato a questo punto", { description: a.description });
                          }}
                          className="text-[9px] text-orange-400 hover:underline shrink-0"
                          title="Torna a questo stato"
                        >
                          ↶ vai
                        </button>
                      )}
                      {isCurrent && (
                        <span className="text-[9px] text-orange-400 shrink-0">● ora</span>
                      )}
                      {i === 0 && actionLog.length > 1 && (
                        <span className="text-[9px] text-muted-foreground/40 shrink-0">↑ recente</span>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── Quick modifications log (compact, sempre visibile quando ci sono modifiche) ── */}
      <AnimatePresence>
        {hasModifications && !historyPanelOpen && (
          <motion.div
            initial={{ height: 0, opacity: 0 }}
            animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0 }}
            className="border-t border-border/20 px-4 py-1.5 bg-muted/10 overflow-hidden"
          >
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="text-[10px] text-amber-400 font-semibold">
                  ⬤ {modifications.length} modific{modifications.length === 1 ? "a" : "he"} · {actionLog.length} azion{actionLog.length === 1 ? "e" : "i"} totali
                </span>
                <button
                  onClick={() => setHistoryPanelOpen(true)}
                  className="text-[10px] text-orange-400 hover:underline"
                >
                  Vedi cronologia →
                </button>
              </div>
              <button
                onClick={() => setModifications([])}
                className="text-[10px] text-muted-foreground hover:text-foreground flex items-center gap-1"
              >
                <RotateCcw className="w-3 h-3" /> Pulisci log compatto
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ── Overlay ri-ottimizzazione in corso ── */}
      {reoptimizing && (
        <div className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-center justify-center">
          <div className="bg-background border border-cyan-500/30 rounded-xl p-6 max-w-sm flex flex-col items-center gap-3 shadow-2xl">
            <Loader2 className="w-8 h-8 animate-spin text-cyan-400" />
            <div className="text-sm font-semibold text-foreground">Ri-ottimizzazione turni…</div>
            <p className="text-xs text-muted-foreground text-center">
              Sto spacchettando le corse dai turni macchina e rilanciando il solver CP-SAT
              con i nuovi orari intermodali.
            </p>
          </div>
        </div>
      )}

      {/* ── Dialog Diff turni v1 (baseline) vs v2 (post-Intermodale) ── */}
      <DiffDialog
        open={diffOpen}
        onClose={() => setDiffOpen(false)}
        diff={scheduleDiff}
        onRevert={baselineResult ? () => {
          setResult(baselineResult);
          pushHistory(baselineResult, "revert_baseline", "Ripristinato baseline pre-intermodale");
          setBaselineResult(null);
          setScheduleDiff(null);
          setDiffOpen(false);
          toast.success("Ripristinato scenario baseline");
        } : undefined}
      />

      {reoptimizeError && (
        <div className="fixed bottom-4 right-4 z-40 bg-red-500/10 border border-red-500/30 rounded-lg px-4 py-2 text-xs text-red-400 max-w-sm">
          ⚠ {reoptimizeError}
        </div>
      )}

      {tripContextMenu.open && tripContextMenu.anchor && tripContextMenu.tripBar && (
        <div
          className="fixed z-[64] min-w-[260px] rounded-lg border border-orange-500/30 bg-background/95 backdrop-blur shadow-2xl p-1"
          style={{ left: tripContextMenu.anchor.x, top: tripContextMenu.anchor.y }}
          role="menu"
          aria-label="Menu contestuale corsa"
          onClick={(e) => e.stopPropagation()}
        >
          <button
            className="w-full text-left px-2 py-1 text-[11px] hover:bg-orange-500/10 rounded"
            role="menuitem"
            onClick={() => openInlineInsert(tripContextMenu.anchor?.side === "left" ? "before" : "after")}
          >
            ↝ Inserisci fuorilinea {tripContextMenu.anchor?.side === "left" ? "PRIMA" : "DOPO"} questa corsa
          </button>
          <div className="my-1 border-t border-border/40" />
          <button
            className="w-full text-left px-2 py-1 text-[11px] text-muted-foreground hover:bg-muted/40 rounded"
            role="menuitem"
            onClick={() => {
              setTripContextMenu({ open: false, anchor: null, tripBar: null });
              toast.info("Modifica corsa disponibile nella prossima iterazione");
            }}
          >
            ✎ Modifica corsa
          </button>
        </div>
      )}

      {inlineDeadhead && (
        <InlineDeadheadPopover
          open={inlineDeadhead.open}
          anchor={inlineDeadhead.anchor}
          mode={inlineDeadhead.mode}
          category={result.shifts.find(s => s.vehicleId === inlineDeadhead.vehicleId)?.category ?? "urbano"}
          defaultFromStop={inlineDeadhead.defaultFromStop}
          defaultToStop={inlineDeadhead.defaultToStop}
          stopOptions={stopOptions}
          gapMin={inlineDeadhead.gapMin}
          calculate={estimateInlineDeadhead}
          onClose={() => setInlineDeadhead(null)}
          onInsert={handleInsertInline}
        />
      )}

      {/* ── Dialog salvataggio scenario con nome ── */}
      <SaveScenarioDialog
        open={saveDialogOpen}
        onClose={() => setSaveDialogOpen(false)}
        defaultName={scenarioName}
        saving={saving}
        onConfirm={handleSave}
      />

      {/* ── Dialog caricamento scenario salvato ── */}
      <LoadScenarioDialog
        open={loadDialogOpen}
        onClose={() => setLoadDialogOpen(false)}
        onLoad={handleLoadScenario}
      />

      {/* ── Dialog gestione trasferimenti a vuoto ── */}
      <DeadheadEditorDialog
        open={deadheadDialogOpen}
        onOpenChange={(o) => { setDeadheadDialogOpen(o); if (!o) setDeadheadDialogFocus(null); }}
        result={result}
        customLabels={customLabels}
        onApply={handleDeadheadApply}
        depotMovementOverrides={depotMovementOverrides}
        onDepotMovementChange={handleDepotMovementChange}
        initialFocus={deadheadDialogFocus}
      />

      {/* ── Aggiungi turno macchina manuale (#NEW) ── */}
      {showAddVehicleDialog && result && (
        <AddVehicleShiftDialog
          suggestedVehicleId={nextVehicleId(result.shifts.map(s => s.vehicleId))}
          existingVehicleIds={result.shifts.map(s => s.vehicleId)}
          onClose={() => setShowAddVehicleDialog(false)}
          onConfirm={handleAddVehicleShift}
        />
      )}

      {/* ── Che cosa mettere nella relazione, prima di generarla ── */}
      {reportDialogOpen && turniGuidaRelazione != null && (
        <ReportOptionsDialog
          lines={lineeDelPiano(result?.shifts)}
          turniGuida={turniGuidaRelazione}
          busy={reportBusy}
          onClose={() => setReportDialogOpen(false)}
          onConfirm={opts => void generateProcessReport(opts)}
        />
      )}
    </div>
  );
}

/* ═══════════════════════════════════════════════════════════════
 *  DiffDialog — confronto turni baseline ↔ post-Intermodale
 * ═══════════════════════════════════════════════════════════════ */

function DiffDialog({
  open, onClose, diff, onRevert,
}: {
  open: boolean;
  onClose: () => void;
  diff: ScheduleDiff | null;
  onRevert?: () => void;
}) {
  if (!open || !diff) return null;

  const dV = diff.vehiclesAfter - diff.vehiclesBefore;
  const dH = diff.serviceHoursAfter - diff.serviceHoursBefore;
  const dK = diff.deadheadKmAfter - diff.deadheadKmBefore;
  const dE = diff.efficiencyAfter - diff.efficiencyBefore;
  const dC = diff.costAfter - diff.costBefore;

  const fmtSign = (n: number, digits = 1) => `${n >= 0 ? "+" : ""}${n.toFixed(digits)}`;
  const colorOf = (n: number, betterIsLower = true) => {
    if (n === 0) return "text-muted-foreground";
    const isGood = betterIsLower ? n < 0 : n > 0;
    return isGood ? "text-green-400" : "text-red-400";
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
      <div className="bg-background border border-cyan-500/30 rounded-xl max-w-3xl w-full max-h-[88vh] overflow-hidden flex flex-col shadow-2xl">
        <div className="px-5 py-3 border-b border-border/30 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <BarChart3 className="w-5 h-5 text-cyan-400" />
            <div>
              <h3 className="text-sm font-display font-bold text-foreground">Confronto turni — Baseline vs Post-Intermodale</h3>
              <p className="text-[10px] text-muted-foreground">Risultato della ri-ottimizzazione CP-SAT con orari spostati per garantire le coincidenze</p>
            </div>
          </div>
          <Button size="sm" variant="ghost" onClick={onClose} className="text-xs h-7">Chiudi</Button>
        </div>

        <div className="flex-1 overflow-auto px-5 py-4 space-y-4">
          {/* ── KPI grid ── */}
          <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
            <DiffStat label="Veicoli" before={diff.vehiclesBefore} after={diff.vehiclesAfter} delta={dV} format={(n) => String(n)} color={colorOf(dV)} />
            <DiffStat label="Ore servizio" before={diff.serviceHoursBefore} after={diff.serviceHoursAfter} delta={dH} format={(n) => n.toFixed(1) + "h"} color={colorOf(dH)} />
            <DiffStat label="Km vuoto" before={diff.deadheadKmBefore} after={diff.deadheadKmAfter} delta={dK} format={(n) => n.toFixed(0) + " km"} color={colorOf(dK)} />
            <DiffStat label="Efficienza %" before={diff.efficiencyBefore} after={diff.efficiencyAfter} delta={dE} format={(n) => n.toFixed(1) + "%"} color={colorOf(dE, false)} />
            <DiffStat label="Costo totale" before={diff.costBefore} after={diff.costAfter} delta={dC} format={(n) => "€ " + n.toFixed(0)} color={colorOf(dC)} />
            <div className="bg-muted/20 rounded-lg p-3 border border-border/30">
              <div className="text-[10px] text-muted-foreground mb-0.5">Modifiche corse</div>
              <div className="text-sm font-mono">
                <span className="text-amber-400 font-bold">{diff.tripsTimeShifted}</span>
                <span className="text-muted-foreground text-[10px]"> orari</span>
                <span className="mx-1.5 text-muted-foreground/40">·</span>
                <span className="text-cyan-400 font-bold">{diff.tripsReassigned}</span>
                <span className="text-muted-foreground text-[10px]"> riassegnate</span>
              </div>
            </div>
          </div>

          {/* ── Banner sintesi ── */}
          <div className={`rounded-lg p-3 border text-xs ${dV > 0 || dC > 0
            ? "bg-amber-500/5 border-amber-500/30 text-amber-300"
            : "bg-green-500/5 border-green-500/30 text-green-300"}`}>
            {dV > 0 && (
              <div className="font-semibold mb-1">⚠ Servono {dV} veicol{dV === 1 ? "o" : "i"} in più per garantire le coincidenze.</div>
            )}
            {dV < 0 && (
              <div className="font-semibold mb-1">✓ Ottimizzazione virtuosa: {Math.abs(dV)} veicol{Math.abs(dV) === 1 ? "o" : "i"} risparmiat{Math.abs(dV) === 1 ? "o" : "i"}.</div>
            )}
            {dV === 0 && (
              <div className="font-semibold mb-1">✓ Stesso numero di veicoli — modifiche orarie assorbite dai turni esistenti.</div>
            )}
            <div className="text-[11px] opacity-80">
              Costo {fmtSign(dC, 0)} € · Ore servizio {fmtSign(dH)}h · Deadhead {fmtSign(dK, 0)} km · Efficienza {fmtSign(dE)}%
            </div>
          </div>

          {/* ── Esempi ── */}
          {diff.examples.length > 0 && (
            <div>
              <div className="text-[11px] font-semibold text-muted-foreground mb-1.5">Esempi di corse modificate</div>
              <div className="border border-border/30 rounded-lg overflow-hidden">
                <table className="w-full text-[11px]">
                  <thead className="bg-muted/30">
                    <tr className="text-left text-[10px] text-muted-foreground">
                      <th className="px-2 py-1.5">Corsa</th>
                      <th className="px-2 py-1.5">Linea</th>
                      <th className="px-2 py-1.5">Veicolo</th>
                      <th className="px-2 py-1.5 text-right">Orario</th>
                      <th className="px-2 py-1.5 text-right">Δ</th>
                    </tr>
                  </thead>
                  <tbody>
                    {diff.examples.map((ex, i) => (
                      <tr key={i} className="border-t border-border/20 hover:bg-muted/10">
                        <td className="px-2 py-1 font-mono text-[10px] text-muted-foreground">{ex.tripId.slice(0, 18)}</td>
                        <td className="px-2 py-1 font-medium">{ex.routeName}</td>
                        <td className="px-2 py-1">
                          {ex.oldVehicle === ex.newVehicle ? (
                            <span className="text-muted-foreground/60">{ex.oldVehicle}</span>
                          ) : (
                            <span className="flex items-center gap-1">
                              <span className="text-muted-foreground line-through">{ex.oldVehicle}</span>
                              <ArrowRight className="w-3 h-3 text-cyan-400" />
                              <span className="text-cyan-300 font-medium">{ex.newVehicle}</span>
                            </span>
                          )}
                        </td>
                        <td className="px-2 py-1 font-mono text-right">
                          {ex.oldDep === ex.newDep ? (
                            <span className="text-muted-foreground/60">{ex.oldDep}</span>
                          ) : (
                            <span>
                              <span className="text-muted-foreground line-through">{ex.oldDep}</span>
                              {" → "}
                              <span className="text-amber-300 font-medium">{ex.newDep}</span>
                            </span>
                          )}
                        </td>
                        <td className={`px-2 py-1 text-right font-mono ${ex.deltaMin === 0 ? "text-muted-foreground/60" : ex.deltaMin > 0 ? "text-orange-400" : "text-cyan-400"}`}>
                          {ex.deltaMin === 0 ? "—" : `${ex.deltaMin > 0 ? "+" : ""}${ex.deltaMin}'`}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>

        <div className="px-5 py-3 border-t border-border/30 flex items-center justify-between gap-2">
          {onRevert && (
            <Button size="sm" variant="outline" onClick={onRevert} className="text-xs h-8">
              <RotateCcw className="w-3.5 h-3.5 mr-1" />
              Ripristina baseline
            </Button>
          )}
          <Button size="sm" onClick={onClose} className="text-xs h-8 ml-auto bg-cyan-600 hover:bg-cyan-700 text-white">
            Mantieni nuovi turni
          </Button>
        </div>
      </div>
    </div>
  );
}

function DiffStat({
  label, before, after, delta, format, color,
}: {
  label: string; before: number; after: number; delta: number;
  format: (n: number) => string; color: string;
}) {
  return (
    <div className="bg-muted/20 rounded-lg p-3 border border-border/30">
      <div className="text-[10px] text-muted-foreground mb-0.5">{label}</div>
      <div className="text-sm font-mono flex items-baseline gap-1.5">
        <span className="text-muted-foreground/60 text-[11px]">{format(before)}</span>
        <ArrowRight className="w-2.5 h-2.5 text-muted-foreground/40" />
        <span className="font-bold text-foreground">{format(after)}</span>
      </div>
      <div className={`text-[10px] font-mono mt-0.5 ${color}`}>
        {delta === 0 ? "— invariato" : `${delta > 0 ? "+" : ""}${typeof delta === "number" && Number.isInteger(delta) ? delta : delta.toFixed(1)}`}
      </div>
    </div>
  );
}
