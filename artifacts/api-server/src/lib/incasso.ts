/**
 * L'INCASSO di un piano di esercizio: il corrispettivo chilometrico che l'ente
 * paga per il servizio (tappa 6.29: è un dato della rete, Azienda → Reti e
 * linee).
 *
 *   incasso = Σ km in linea × €/km della rete della corsa
 *           + Σ km a vuoto  × €/km della rete, dove la rete li paga
 *
 * Le regole sono quelle del calcolo dei turni macchina
 * (scripts/vehicle_scheduler_cpsat.py, corrispettivo_vuoti), così il conto
 * della relazione e quello del motore non si contraddicono:
 *  - un km a vuoto verso una corsa (uscita dal deposito compresa) prende il
 *    corrispettivo della rete della corsa che va a servire;
 *  - il rientro in deposito dopo l'ultima corsa, quello della corsa appena
 *    fatta; il rientro a metà giornata (andata e nuova uscita), quello della
 *    corsa che la vettura va a fare dopo;
 *  - una rete senza corrispettivo indicato non incassa niente, e lo si dice.
 *
 * I km in linea sono quelli veri del percorso di ogni corsa (lib/km-programmati:
 * lunghezzePercorsi), non la stima del motore (durata × velocità media). Una
 * corsa di cui non si conosce il percorso resta fuori dal conto, e il conto lo
 * dichiara: meglio un incasso dichiarato incompleto che uno inventato.
 */
import { classifyRoute, retiInVigore, type Rete } from "./reti-linee";

export interface IncassoRete {
  rete: string;
  nome: string;
  /** €/km al netto dell'IVA; null: la rete non l'ha indicato. */
  corrispettivoKm: number | null;
  /** Se la rete paga anche i km a vuoto. */
  suVuoti: boolean;
  corse: number;
  /** Corse di cui non si conosce la lunghezza del percorso: fuori dal conto. */
  corseSenzaKm: number;
  kmLinea: number;
  kmVuoto: number;
  /** I km a vuoto che la rete paga (tutti o nessuno). */
  kmVuotoPagati: number;
  euroLinea: number;
  euroVuoti: number;
  euro: number;
}

export interface IncassoDelPiano {
  reti: IncassoRete[];
  totale: {
    corse: number; corseSenzaKm: number; kmLinea: number; kmVuoto: number; kmVuotoPagati: number;
    euroLinea: number; euroVuoti: number; euro: number;
  };
  /** Le reti del piano che non hanno un corrispettivo: incassano zero. */
  retiSenzaCorrispettivo: string[];
  fonte: string;
}

const tondo = (x: number, cifre: number) => { const f = 10 ** cifre; return Math.round(x * f) / f; };
const numero = (x: unknown): number => { const n = Number(x); return Number.isFinite(n) && n > 0 ? n : 0; };

/**
 * I km a vuoto di ogni tratta non di servizio di un turno macchina: i vuoti
 * (type "deadhead") e i RIENTRI IN DEPOSITO a metà giornata (type "depot",
 * andata più nuova uscita). Fino a fine novembre 2026 il salvataggio toglieva
 * i km ai rientri, che però stanno nel totale del turno (totalDeadheadKm):
 * per quegli scenari i km che mancano si dividono fra i rientri senza km.
 */
export function kmDelleTratteAVuoto(shift: any): Map<number, number> {
  const voci: any[] = Array.isArray(shift?.trips) ? shift.trips : [];
  const km = new Map<number, number>();
  const rientriSenzaKm: number[] = [];
  let somma = 0;
  voci.forEach((t, i) => {
    if (t?.type !== "deadhead" && t?.type !== "depot") return;
    const k = numero(t.deadheadKm);
    if (k > 0) { km.set(i, k); somma += k; }
    else if (t.type === "depot") rientriSenzaKm.push(i);
  });
  const mancano = numero(shift?.totalDeadheadKm) - somma;
  if (mancano > 0.05 && rientriSenzaKm.length > 0) {
    for (const i of rientriSenzaKm) km.set(i, mancano / rientriSenzaKm.length);
  }
  return km;
}

/**
 * L'incasso dei turni macchina di un piano.
 *
 * shifts: i turni macchina come li salva il calcolo (result.shifts): ogni
 *   voce di `trips` è una corsa (type "trip", tripId, routeName) o un vuoto
 *   (type "deadhead", deadheadKm), nell'ordine in cui la vettura li fa.
 * kmCorsa: la lunghezza in km del percorso della corsa, o null se non si sa.
 */
export function incassoDelPiano(
  shifts: readonly any[],
  kmCorsa: (tripId: string) => number | null,
  reti: readonly Rete[] = retiInVigore().reti,
): IncassoDelPiano {
  const perRete = new Map<string, IncassoRete>();
  const voce = (routeName: unknown): IncassoRete => {
    const id = classifyRoute(routeName == null ? null : String(routeName));
    let v = perRete.get(id);
    if (!v) {
      const r = reti.find((x) => x.rete === id);
      v = {
        rete: id, nome: r?.nome ?? id,
        corrispettivoKm: r?.corrispettivoKm ?? null, suVuoti: r?.corrispettivoSuVuoti === true,
        corse: 0, corseSenzaKm: 0, kmLinea: 0, kmVuoto: 0, kmVuotoPagati: 0, euroLinea: 0, euroVuoti: 0, euro: 0,
      };
      perRete.set(id, v);
    }
    return v;
  };

  for (const s of shifts ?? []) {
    const voci: any[] = Array.isArray(s?.trips) ? s.trips : [];
    const corse = voci.map((t, i) => (t?.type === "trip" ? i : -1)).filter((i) => i >= 0);
    const vuoti = kmDelleTratteAVuoto(s);
    for (let i = 0; i < voci.length; i++) {
      const t = voci[i];
      if (t?.type === "trip") {
        const v = voce(t.routeName);
        v.corse += 1;
        const km = kmCorsa(String(t.tripId ?? ""));
        if (km == null || !Number.isFinite(km) || km <= 0) v.corseSenzaKm += 1;
        else v.kmLinea += km;
      } else if (t?.type === "deadhead" || t?.type === "depot") {
        const km = vuoti.get(i) ?? 0;
        if (km === 0) continue;
        // la corsa che il vuoto va a servire; dopo l'ultima, quella appena fatta
        const dopo = corse.find((k) => k > i);
        const prima = [...corse].reverse().find((k) => k < i);
        const rif = dopo != null ? voci[dopo] : prima != null ? voci[prima] : null;
        if (!rif) continue;
        const v = voce(rif.routeName);
        v.kmVuoto += km;
        if (v.suVuoti) v.kmVuotoPagati += km;
      }
    }
  }

  const elenco = [...perRete.values()].map((v) => {
    const c = v.corrispettivoKm ?? 0;
    const euroLinea = v.kmLinea * c, euroVuoti = v.kmVuotoPagati * c;
    return {
      ...v,
      kmLinea: tondo(v.kmLinea, 1), kmVuoto: tondo(v.kmVuoto, 1), kmVuotoPagati: tondo(v.kmVuotoPagati, 1),
      euroLinea: tondo(euroLinea, 2), euroVuoti: tondo(euroVuoti, 2), euro: tondo(euroLinea + euroVuoti, 2),
    };
  });
  const ordine = new Map(reti.map((r, i) => [r.rete, i]));
  elenco.sort((a, b) => (ordine.get(a.rete) ?? 999) - (ordine.get(b.rete) ?? 999) || a.rete.localeCompare(b.rete));
  const somma = (k: keyof IncassoRete) => elenco.reduce((t, v) => t + Number(v[k] || 0), 0);
  return {
    reti: elenco,
    totale: {
      corse: somma("corse"), corseSenzaKm: somma("corseSenzaKm"),
      kmLinea: tondo(somma("kmLinea"), 1), kmVuoto: tondo(somma("kmVuoto"), 1), kmVuotoPagati: tondo(somma("kmVuotoPagati"), 1),
      euroLinea: tondo(somma("euroLinea"), 2), euroVuoti: tondo(somma("euroVuoti"), 2), euro: tondo(somma("euro"), 2),
    },
    retiSenzaCorrispettivo: elenco.filter((v) => v.corrispettivoKm == null).map((v) => v.nome),
    fonte: "corrispettivo €/km di ogni rete (Azienda → Reti e linee); km in linea dal percorso di ogni corsa "
      + "(Planning Studio); km a vuoto dai turni macchina, pagati solo dove la rete li paga",
  };
}
