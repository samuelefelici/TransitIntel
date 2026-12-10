/* NCC: i pezzi comuni delle schede (chiavi delle richieste, stili, scaricare un file). */
import type { QueryClient } from "@tanstack/react-query";

export const CHIAVE = ["ncc"] as const;
/** Dopo una scrittura si rilegge tutto quello che la pagina mostra: i costi dipendono da tutto. */
export const rileggi = (qc: QueryClient) => qc.invalidateQueries({ queryKey: CHIAVE });

export const btn = "px-2.5 py-1.5 rounded-lg text-[11px] border border-border/40 hover:bg-white/5 inline-flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed";
export const btnPrimario = "px-2.5 py-1.5 rounded-lg text-[11px] bg-violet-600 hover:bg-violet-500 text-white inline-flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed";
export const btnPericolo = "px-2.5 py-1.5 rounded-lg text-[11px] border border-rose-500/40 text-rose-200 hover:bg-rose-500/10 inline-flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed";
/** un campo con la sua larghezza (w-20, w-48…): senza w-full, che in Tailwind vincerebbe sulle altre */
export const campoStretto = "h-8 rounded-md border border-input bg-background px-2 text-[12px] disabled:opacity-60";
export const campo = `${campoStretto} w-full`;
export const etichetta = "text-[11px] text-muted-foreground";
export const tabella = "w-full text-[12px] border-collapse";
export const th = "px-2 py-1.5 text-left font-medium text-muted-foreground whitespace-nowrap";
export const td = "px-2 py-1.5 align-top";
/** Testo o spunta nella riga di una tabella con campi alti 8: in linea con il centro del campo. */
export const tdAccanto = "px-2 pt-3.5 pb-1.5 align-top";

/** Scarica un testo come file (l'esportazione CSV). */
export function scarica(nome: string, testo: string, tipo = "text/csv;charset=utf-8"): void {
  const url = URL.createObjectURL(new Blob([testo], { type: tipo }));
  const a = document.createElement("a");
  a.href = url;
  a.download = nome;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
