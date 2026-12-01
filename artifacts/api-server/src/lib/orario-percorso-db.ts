/**
 * L'orario-percorso delle corse di un piano: le corse del progetto Planning
 * Studio (per id, quelle dei turni macchina) e i passaggi osservati sui loro
 * tratti, col calcolo unico (tratte-osservate-db.ts). Le regole sono in
 * orario-percorso.ts.
 */
import { db } from "@workspace/db";
import { sql } from "drizzle-orm";
import { leggiTratte } from "./tratte-osservate-db";
import { giornataOggi } from "./service-day";
import { Osservato, giorniOsservati, secondi, type TipoGiorno } from "./percorrenze-reali";
import { orarioPercorso, type CorsaDiLinea, type VersoOrario } from "./orario-percorso";
import { normalizzaColore } from "./colore-linea";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** La finestra osservata: tredici settimane, come l'analisi della linea. */
export const GIORNI_FINESTRA = 91;

export interface OrarioPercorsoDelPiano {
  osservazione: {
    tipoGiorno: TipoGiorno;
    /** giornate del tipo nella finestra, e la prima e l'ultima */
    giornate: number;
    dal: string | null;
    al: string | null;
    /** passaggi usati, sui tratti delle linee del piano */
    transiti: number;
    fonte: string;
    disponibile: boolean;
  };
  versi: VersoOrario[];
}

export async function orarioPercorsoDelPiano(
  psId: string, tripIds: string[], tipo: TipoGiorno,
  opt: { feedId: string | null; oggi?: string; giorni?: number },
): Promise<OrarioPercorsoDelPiano> {
  const ids = [...new Set(tripIds)].filter(x => UUID_RE.test(x));
  const date = giorniOsservati(tipo, opt.oggi ?? giornataOggi(), opt.giorni ?? GIORNI_FINESTRA);
  const vuoto = (disponibile: boolean): OrarioPercorsoDelPiano => ({
    osservazione: {
      tipoGiorno: tipo, giornate: date.length, dal: date[date.length - 1] ?? null, al: date[0] ?? null,
      transiti: 0, fonte: "SIRI", disponibile,
    },
    versi: [],
  });
  if (!UUID_RE.test(psId) || ids.length === 0) return vuoto(false);

  const r = await db.execute<any>(sql`
    SELECT t.id AS trip_id, t.variant_id, t.direction,
           r.short_name, r.color, v.name AS variant_name,
           st.stop_seq, st.arrival_time, st.departure_time,
           s.id AS stop_id, s.gtfs_id, s.name AS stop_name, s.cluster_id, s.lat, s.lon
      FROM ps_trips t
      JOIN ps_routes r ON r.id = t.route_id
      LEFT JOIN ps_route_variants v ON v.id = t.variant_id
      JOIN ps_stop_times st ON st.trip_id = t.id
      JOIN ps_stops s ON s.id = st.stop_id
     WHERE t.project_id = ${psId}::uuid
       AND t.id = ANY(${`{${ids.join(",")}}`}::uuid[])
     ORDER BY t.id, st.stop_seq`);
  const per = new Map<string, CorsaDiLinea>();
  for (const x of r.rows as any[]) {
    let c = per.get(x.trip_id);
    if (!c) {
      c = {
        tripId: x.trip_id, variantId: String(x.variant_id ?? x.trip_id), direzione: x.direction ?? null,
        linea: String(x.short_name ?? "–"), colore: normalizzaColore(x.color), variante: x.variant_name ?? null,
        fermate: [],
      };
      per.set(x.trip_id, c);
    }
    c.fermate.push({
      stopId: x.stop_id, gtfsId: x.gtfs_id ?? null, nome: x.stop_name ?? "", clusterId: x.cluster_id ?? null,
      lat: x.lat != null ? Number(x.lat) : null, lon: x.lon != null ? Number(x.lon) : null,
      arrivoS: secondi(x.arrival_time), partenzaS: secondi(x.departure_time),
    });
  }
  const corse = [...per.values()];

  const coppie = new Map<string, { da: string; a: string }>();
  for (const c of corse) {
    for (let i = 0; i + 1 < c.fermate.length; i++) {
      const da = c.fermate[i].gtfsId, a = c.fermate[i + 1].gtfsId;
      if (da && a) coppie.set(`${da}>${a}`, { da, a });
    }
  }
  /* Solo la giornata: il diagramma è la corsa tipica, non quella di un'ora. */
  const l = await leggiTratte({ date, coppie: [...coppie.values()], feedId: opt.feedId });
  const oss = new Osservato();
  for (const t of l.tratte) {
    oss.aggiungi(t.da, t.a, null, { n: t.n, giorni: t.giorni, medianaS: t.medianaS, p85S: t.p85S, sosta: t.sosta });
  }
  return {
    osservazione: {
      tipoGiorno: tipo, giornate: date.length, dal: date[date.length - 1] ?? null, al: date[0] ?? null,
      transiti: l.transiti, fonte: l.soloSiri ? "SIRI" : "transiti AVM (origine non distinta)", disponibile: l.disponibile,
    },
    versi: orarioPercorso(corse, oss),
  };
}
