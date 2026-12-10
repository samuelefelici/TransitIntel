/**
 * NCC: il noleggio con conducente. Al posto del foglio Excel mensile.
 *
 * Dentro l'area decidono i ruoli NCC, dati utente per utente in Utenti e
 * accessi (NCC 5/6):
 *   Sales       il calendario: mette i servizi venduti, con il prezzo;
 *   Operations  il calendario: assegna conducenti e vetture, allega documenti;
 *   Accounting  il calendario (prezzi e documenti) e il consuntivo: i servizi
 *               del mese con il costo di ogni conducente secondo il CCNL, la
 *               verifica e la chiusura, i conducenti, le località, l'import.
 * Tariffe, residenze e contratti li decide l'amministratore, che ha tutti i
 * ruoli. Il calcolo lo fa l'API (api-server/src/lib/ncc/calcolo.ts); chi può
 * fare che cosa lo decide l'API (routes/ncc.ts): qui si mostrano solo le
 * schede del proprio ruolo.
 */
import { useState } from "react";
import { CarFront } from "lucide-react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useSolaLettura } from "@/hooks/use-sola-lettura";
import { useAuth } from "@/hooks/use-auth";
import { NOMI_RUOLI_NCC } from "@workspace/permessi";
import { ruoliNccUtente } from "@/lib/ncc";
import { Calendario } from "@/components/ncc/Calendario";
import { ServiziMese } from "@/components/ncc/ServiziMese";
import { Conducenti } from "@/components/ncc/Conducenti";
import { Residenze } from "@/components/ncc/Residenze";
import { Localita } from "@/components/ncc/Localita";
import { Tariffe } from "@/components/ncc/Tariffe";
import { ImportStorico } from "@/components/ncc/ImportStorico";

type Scheda = "calendario" | "servizi" | "conducenti" | "residenze" | "localita" | "tariffe" | "import";

export default function NccPage() {
  const { solaLettura } = useSolaLettura();
  const { user, isAdmin } = useAuth();
  const ruoli = ruoliNccUtente(user);
  /* il consuntivo è di Accounting; tariffe e residenze le apre anche Accounting, ma le scrive l'amministratore */
  const contabile = ruoli.includes("accounting");
  const [scheda, setScheda] = useState<Scheda>("calendario");
  /* una destinazione non riconosciuta, scelta dai servizi o dall'import: la scheda Località la propone */
  const [daScegliere, setDaScegliere] = useState<string | null>(null);
  const riconosci = (testo: string) => { setDaScegliere(testo); setScheda("localita"); };

  return (
    <div className="p-6 max-w-7xl mx-auto space-y-5">
      <div className="flex items-start gap-3">
        <CarFront className="w-6 h-6 text-primary mt-0.5" />
        <div>
          <h1 className="text-xl font-semibold">Noleggio con conducente</h1>
          <p className="text-sm text-muted-foreground max-w-3xl">
            Il calendario dei servizi venduti, con conducenti, vetture e documenti
            {contabile && <>; il consuntivo del mese e il costo di ogni conducente secondo il CCNL: lavoro, notturno e festivo,
              supplementare per chi è a tempo parziale, inoperoso, trasferta, indennità di noleggio, pasti e spese. Ogni servizio si verifica;
              un mese chiuso resta com'era</>}.
            {" "}{isAdmin ? "Come amministratore hai tutti i ruoli." : `Il tuo ruolo: ${ruoli.map(r => NOMI_RUOLI_NCC[r]).join(", ") || "nessuno"}.`}
            {solaLettura && " Hai il noleggio in sola lettura."}
          </p>
        </div>
      </div>

      <Tabs value={scheda} onValueChange={v => setScheda(v as Scheda)}>
        <TabsList className="mb-4 flex h-auto flex-wrap justify-start gap-1 bg-muted p-1">
          <TabsTrigger value="calendario">Calendario</TabsTrigger>
          {contabile && (
            <>
              <TabsTrigger value="servizi">Servizi del mese</TabsTrigger>
              <TabsTrigger value="conducenti">Conducenti</TabsTrigger>
              <TabsTrigger value="residenze">Residenze di servizio</TabsTrigger>
              <TabsTrigger value="localita">Località</TabsTrigger>
              <TabsTrigger value="tariffe">Tariffe</TabsTrigger>
              <TabsTrigger value="import">Import dal foglio</TabsTrigger>
            </>
          )}
        </TabsList>
        <TabsContent value="calendario"><Calendario /></TabsContent>
        {contabile && (
          <>
            <TabsContent value="servizi"><ServiziMese onRiconosci={riconosci} /></TabsContent>
            <TabsContent value="conducenti"><Conducenti /></TabsContent>
            <TabsContent value="residenze"><Residenze /></TabsContent>
            <TabsContent value="localita"><Localita daScegliere={daScegliere} /></TabsContent>
            <TabsContent value="tariffe"><Tariffe /></TabsContent>
            <TabsContent value="import"><ImportStorico onRiconosci={riconosci} /></TabsContent>
          </>
        )}
      </Tabs>
    </div>
  );
}
