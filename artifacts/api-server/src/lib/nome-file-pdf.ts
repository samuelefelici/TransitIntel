/**
 * Il nome del file PDF di una relazione, dal suo titolo: va nell'header
 * Content-Disposition, quindi solo lettere senza accenti, cifre e trattini
 * (niente virgolette, a capo o barre che rompano l'header o il percorso).
 */
export function nomeFilePdf(titolo: unknown, id: string): string {
  const base = String(titolo ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 80);
  return `relazione-${base || String(id).slice(0, 8)}.pdf`;
}
