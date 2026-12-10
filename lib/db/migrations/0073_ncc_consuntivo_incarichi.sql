-- ════════════════════════════════════════════════════════════════════════
-- 0073 — NCC: il consuntivo nasce dall'incarico
-- ────────────────────────────────────────────────────────────────────────
--   ncc_servizi.incarico_id  l'incarico (una prenotazione, un conducente) di
--                            cui il servizio è il consuntivo: un servizio di
--                            un giorno, o tutte le giornate di un viaggio di
--                            più giorni. NULL = scritto a mano o importato,
--                            come prima. Un incarico col consuntivo non si
--                            toglie (ON DELETE RESTRICT): prima Accounting
--                            toglie il consuntivo;
--   ncc_servizi_incarico_giorno  un incarico non ha due servizi nello stesso
--                            giorno. Che un incarico abbia un consuntivo solo
--                            (un servizio, o un viaggio) lo controlla l'API,
--                            sotto il lucchetto della prenotazione.
-- Il margine (prezzo di vendita meno il costo dei conducenti) non si salva:
-- lo calcola l'API dai costi del mese, come il consuntivo.
-- Compatibile col codice di prima: la colonna è facoltativa e il codice di
-- prima non la legge.
-- ════════════════════════════════════════════════════════════════════════
DO $ncc$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                  WHERE attrelid = pg_catalog.to_regclass('public.ncc_servizi') AND attname = 'incarico_id'
                    AND attnum > 0 AND NOT attisdropped) THEN
    ALTER TABLE public.ncc_servizi ADD COLUMN incarico_id uuid
      CONSTRAINT ncc_servizi_incarico REFERENCES public.ncc_incarichi (id) ON DELETE RESTRICT;
  END IF;
  IF pg_catalog.to_regclass('public.ncc_servizi_incarico_giorno') IS NULL THEN
    CREATE UNIQUE INDEX ncc_servizi_incarico_giorno ON public.ncc_servizi (incarico_id, data) WHERE incarico_id IS NOT NULL;
  END IF;
END $ncc$;
--> statement-breakpoint
-- La regola di ncc_servizi nel registro: quella della 0069, col valore anche dell'incarico.
SELECT registro.sorveglia('public.ncc_servizi', ARRAY['id'], 'ncc_conducente', 'conducente_id', false,
  ARRAY['data', 'giornata_viaggio', 'origine', 'verificato_il', 'incarico_id'], ARRAY['aggiornato_il']);
