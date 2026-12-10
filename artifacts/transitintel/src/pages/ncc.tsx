/**
 * NCC: il noleggio con conducente. Al posto del foglio Excel mensile: i servizi
 * del mese (anche i viaggi di più giorni) con il costo di ogni conducente
 * calcolato dal CCNL, la verifica e la chiusura del mese, i contratti dei
 * conducenti e le loro residenze di servizio, le località delle destinazioni,
 * le tariffe per data e l'import del foglio storico.
 *
 * Il calcolo lo fa l'API (api-server/src/lib/ncc/calcolo.ts); qui si mostra e si
 * scrive. Tariffe, residenze e contratti li decide l'amministratore.
 */
import { useState } from "react";
import { CarFront } from "lucide-react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useSolaLettura } from "@/hooks/use-sola-lettura";
import { ServiziMese } from "@/components/ncc/ServiziMese";
import { Conducenti } from "@/components/ncc/Conducenti";
import { Residenze } from "@/components/ncc/Residenze";
import { Localita } from "@/components/ncc/Localita";
import { Tariffe } from "@/components/ncc/Tariffe";
import { ImportStorico } from "@/components/ncc/ImportStorico";

type Scheda = "servizi" | "conducenti" | "residenze" | "localita" | "tariffe" | "import";

export default function NccPage() {
  const { solaLettura } = useSolaLettura();
  const [scheda, setScheda] = useState<Scheda>("servizi");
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
            I servizi del mese, anche i viaggi di più giorni, e il costo di ogni conducente secondo il CCNL: lavoro, notturno e festivo,
            supplementare per chi è a tempo parziale, inoperoso, trasferta, indennità di noleggio, pasti e spese. Ogni servizio si verifica;
            un mese chiuso resta com'era.
            {solaLettura && " Hai il noleggio in sola lettura."}
          </p>
        </div>
      </div>

      <Tabs value={scheda} onValueChange={v => setScheda(v as Scheda)}>
        <TabsList className="mb-4 flex h-auto flex-wrap justify-start gap-1 bg-muted p-1">
          <TabsTrigger value="servizi">Servizi del mese</TabsTrigger>
          <TabsTrigger value="conducenti">Conducenti</TabsTrigger>
          <TabsTrigger value="residenze">Residenze di servizio</TabsTrigger>
          <TabsTrigger value="localita">Località</TabsTrigger>
          <TabsTrigger value="tariffe">Tariffe</TabsTrigger>
          <TabsTrigger value="import">Import dal foglio</TabsTrigger>
        </TabsList>
        <TabsContent value="servizi"><ServiziMese onRiconosci={riconosci} /></TabsContent>
        <TabsContent value="conducenti"><Conducenti /></TabsContent>
        <TabsContent value="residenze"><Residenze /></TabsContent>
        <TabsContent value="localita"><Localita daScegliere={daScegliere} /></TabsContent>
        <TabsContent value="tariffe"><Tariffe /></TabsContent>
        <TabsContent value="import"><ImportStorico onRiconosci={riconosci} /></TabsContent>
      </Tabs>
    </div>
  );
}
