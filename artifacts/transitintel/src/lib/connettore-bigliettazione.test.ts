import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";
import {
  connettorePronto, daQuanto, erroreDatabase, fraApici, indirizzoDiCerbero, testoContatto, testoEsito, testoRichiesta,
  type DatiDatabase, type StatoConnettore,
} from "./connettore-bigliettazione";

const CHIAVE = `cb_${"Ab9_-".repeat(8)}xyz`;
const MODELLO = readFileSync(join(__dirname, "../../public/strumenti/connettore-bigliettazione.ps1"), "utf8").replace(/^\uFEFF/, "");

const stato = (s: Partial<StatoConnettore> = {}): StatoConnettore => ({
  creataIl: "2026-12-10T08:00:00Z", creataDa: "Tea Tariffe", vistoIl: null, vistoComputer: null, vistoVersione: null,
  collegato: false, richiesta: null, esito: null, ...s,
});

describe("il connettore da scaricare", () => {
  it("ha l'indirizzo di Cerbero e la chiave al posto dei segnaposto, e nient'altro cambia", () => {
    expect(CHIAVE).toMatch(/^cb_[A-Za-z0-9_-]{43}$/);
    const pronto = connettorePronto(MODELLO, "https://api.cerbero.example", CHIAVE);
    expect(pronto).toContain("$INDIRIZZO = 'https://api.cerbero.example'");
    expect(pronto).toContain(`$CHIAVE = '${CHIAVE}'`);
    expect(pronto).not.toContain("__INDIRIZZO_DI_CERBERO__");
    expect(pronto).not.toContain("__CHIAVE_DEL_CONNETTORE__");
    expect(pronto.length).toBe(MODELLO.length - "__INDIRIZZO_DI_CERBERO__".length - "__CHIAVE_DEL_CONNETTORE__".length
      + "https://api.cerbero.example".length + CHIAVE.length);
  });

  it("i $ della chiave o dell'indirizzo non diventano schemi di sostituzione", () => {
    expect(() => connettorePronto(MODELLO, "https://x.example/$&", CHIAVE)).toThrow(/indirizzo/);
  });

  it("non scrive niente che possa uscire dagli apici di PowerShell", () => {
    expect(() => connettorePronto(MODELLO, "https://x.example/'; Remove-Item C:\\", CHIAVE)).toThrow(/indirizzo/);
    expect(() => connettorePronto(MODELLO, "ftp://x.example", CHIAVE)).toThrow(/indirizzo/);
    expect(() => connettorePronto(MODELLO, "https://x.example", `${CHIAVE}'`)).toThrow(/chiave/);
    expect(() => connettorePronto(MODELLO, "https://x.example", "cb_corta")).toThrow(/chiave/);
  });

  it("un file senza i segnaposto (o con due) non si usa", () => {
    expect(() => connettorePronto("niente", "https://x.example", CHIAVE)).toThrow(/file del connettore/);
    expect(() => connettorePronto(MODELLO + MODELLO, "https://x.example", CHIAVE)).toThrow(/file del connettore/);
  });

  it("parla con l'API, o con questa pagina se l'API sta qui", () => {
    expect(indirizzoDiCerbero("https://api.cerbero.example/", "https://cerbero.example")).toBe("https://api.cerbero.example");
    expect(indirizzoDiCerbero("", "https://cerbero.example")).toBe("https://cerbero.example");
  });
});

describe("i dati del database nel connettore (tappa 7.44)", () => {
  const db = (d: Partial<DatiDatabase> = {}): DatiDatabase => ({ server: "", database: "", utente: "", password: "", ...d });
  const riga = (testo: string, nome: string) => testo.split("\n").find((r) => r.startsWith(`$${nome} = `));

  it("senza dati le quattro righe restano vuote: il connettore chiede", () => {
    const pronto = connettorePronto(MODELLO, "https://x.example", CHIAVE, db());
    for (const n of ["DB_SERVER", "DB_NOME", "DB_UTENTE", "DB_PASSWORD"]) expect(riga(pronto, n)).toBe(`$${n} = ''`);
  });

  it("server, database, utente e password al loro posto, fra apici", () => {
    const pronto = connettorePronto(MODELLO, "https://x.example", CHIAVE,
      db({ server: " PC-SQL\\ISTANZA,1433 ", database: "Biglietti Prova", utente: "lettore", password: " p'a\u2019s$s` " }));
    expect(riga(pronto, "DB_SERVER")).toBe("$DB_SERVER = 'PC-SQL\\ISTANZA,1433'");
    expect(riga(pronto, "DB_NOME")).toBe("$DB_NOME = 'Biglietti Prova'");
    expect(riga(pronto, "DB_UTENTE")).toBe("$DB_UTENTE = 'lettore'");
    /* la password così com'è, spazi compresi; gli apici raddoppiati, anche quelli tipografici */
    expect(riga(pronto, "DB_PASSWORD")).toBe("$DB_PASSWORD = ' p''a\u2019\u2019s$s` '");
  });

  it("gli apici raddoppiati: non si esce dalla stringa di PowerShell", () => {
    expect(fraApici("a'b")).toBe("'a''b'");
    expect(fraApici("\u2018x\u201b")).toBe("'\u2018\u2018x\u201b\u201b'");
    expect(fraApici("")).toBe("''");
  });

  it("dati che non vanno non entrano nel file", () => {
    expect(erroreDatabase(db())).toBeNull();
    expect(erroreDatabase(db({ server: "PC", database: "B" }))).toBeNull();
    expect(erroreDatabase(db({ server: "PC" }))).toMatch(/tutti e due/);
    expect(erroreDatabase(db({ server: "PC SQL", database: "B" }))).toMatch(/senza spazi/);
    expect(erroreDatabase(db({ server: "PC'; x", database: "B" }))).toMatch(/senza spazi/);
    expect(erroreDatabase(db({ server: "PC", database: "B", password: "x" }))).toMatch(/serve anche l'utente/);
    expect(erroreDatabase(db({ server: "PC", database: "B", utente: "u", password: "a\nb" }))).toMatch(/caratteri/);
    expect(erroreDatabase(db({ server: "PC", database: "x".repeat(129) }))).toMatch(/128/);
    expect(() => connettorePronto(MODELLO, "https://x.example", CHIAVE, db({ server: "PC" }))).toThrow(/tutti e due/);
  });
});

describe("lo stato, a parole", () => {
  const adesso = Date.parse("2026-12-10T10:00:00Z");

  it("collegato, mai sentito, o non sentito da un po'", () => {
    expect(testoContatto(stato(), adesso)).toMatch(/^Non si è ancora fatto sentire/);
    expect(testoContatto(stato({ vistoIl: "2026-12-10T09:59:30Z", vistoComputer: "PC-TARIFFE", vistoVersione: "1.0", collegato: true }), adesso))
      .toBe("Collegato dal computer PC-TARIFFE (versione 1.0).");
    expect(testoContatto(stato({ vistoIl: "2026-12-10T09:55:00Z", vistoComputer: "PC-TARIFFE" }), adesso))
      .toBe("Non collegato: l'ultima volta si è fatto sentire dal computer PC-TARIFFE 5 minuti fa. Il computer è acceso, con l'utente entrato in Windows?");
  });

  it("da quanto", () => {
    expect(daQuanto("2026-12-10T09:59:50Z", adesso)).toBe("adesso");
    expect(daQuanto("2026-12-10T09:59:00Z", adesso)).toBe("un minuto fa");
    expect(daQuanto("2026-12-10T07:00:00Z", adesso)).toMatch(/^il /);
  });

  it("l'aggiornamento in corso e com'è andato l'ultimo", () => {
    const richiesta = { id: "r", il: "2026-12-10T09:59:00Z", da: "Tea Tariffe", presaIl: null };
    expect(testoRichiesta(stato())).toBeNull();
    expect(testoRichiesta(stato({ richiesta, collegato: true }))).toMatch(/entro pochi secondi/);
    expect(testoRichiesta(stato({ richiesta }))).toMatch(/appena il connettore si fa sentire/);
    expect(testoRichiesta(stato({ richiesta: { ...richiesta, presaIl: "2026-12-10T09:59:05Z" } }))).toMatch(/sta leggendo/);
    expect(testoEsito(stato({ esito: { esito: "ok", il: "2026-12-10T09:59:20Z", testo: "8 punti tariffari e 5 righe" } })))
      .toMatch(/^Ultimo aggiornamento il .*: 8 punti tariffari e 5 righe\.$/);
    expect(testoEsito(stato({ esito: { esito: "errore", il: "2026-12-10T09:59:20Z", testo: "Accesso negato" } })))
      .toMatch(/non riuscito: Accesso negato$/);
  });
});
