-- ════════════════════════════════════════════════════════════════════════
-- 0070 — NCC: residenze di servizio, cognome e nome, part-time in
--        percentuale, viaggi di più giorni
-- ────────────────────────────────────────────────────────────────────────
--   ncc_residenze   le residenze di servizio dei conducenti, col comune e la
--                   provincia: l'inoperoso «in provincia» si misura su quella
--                   del conducente (CCNL art. 26 A c). Una sola è la sede:
--                   chi ha un'altra residenza ha la trasferta;
--   ncc_conducenti  + cognome e nome_proprio (`nome` resta il nome intero,
--                   «Cognome Nome», che mostrano le pagine e da cui viene la
--                   chiave dell'import); + percentuale_part_time (del tempo
--                   pieno: 40 ore su 6 giorni, 6h40 al giorno; NULL = tempo
--                   pieno); + residenza_id;
--   ncc_servizi     + viaggio_id: i giorni di uno stesso viaggio di più giorni
--                   (ognuno una giornata convenzionale, CCNL art. 26 A).
-- Compatibile col codice di prima: part_time, minuti_giornalieri e
-- residenza_fuori_sede restano (l'API nuova li tiene allineati) e si tolgono
-- in una migrazione successiva. I conducenti che ci sono già prendono cognome
-- e nome dal nome intero (l'ultima parola è il nome) e la percentuale dai
-- minuti giornalieri; la residenza la sceglie l'amministratore.
-- ════════════════════════════════════════════════════════════════════════
DO $ncc$
BEGIN
  IF pg_catalog.to_regclass('public.ncc_residenze') IS NULL THEN
    CREATE TABLE public.ncc_residenze (
      id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      nome          text NOT NULL CONSTRAINT ncc_residenze_nome
                      CHECK (char_length(btrim(nome)) BETWEEN 1 AND 80 AND nome !~ '[[:cntrl:]]'),
      comune        text NOT NULL CONSTRAINT ncc_residenze_comune
                      CHECK (char_length(btrim(comune)) BETWEEN 1 AND 120 AND comune !~ '[[:cntrl:]]'),
      provincia     text NOT NULL CONSTRAINT ncc_residenze_provincia CHECK (provincia ~ '^[A-Z]{2}$'),
      sede          boolean NOT NULL DEFAULT false,
      aggiornato_il timestamptz NOT NULL DEFAULT now()
    );
    CREATE UNIQUE INDEX ncc_residenze_nome_unico ON public.ncc_residenze (lower(btrim(nome)));
    -- una residenza sola è la sede
    CREATE UNIQUE INDEX ncc_residenze_una_sede ON public.ncc_residenze (sede) WHERE sede;
    IF pg_catalog.to_regrole('cerbero_owner') IS NOT NULL THEN
      ALTER TABLE public.ncc_residenze OWNER TO cerbero_owner;
    END IF;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                  WHERE attrelid = pg_catalog.to_regclass('public.ncc_conducenti') AND attname = 'cognome' AND NOT attisdropped) THEN
    ALTER TABLE public.ncc_conducenti
      ADD COLUMN cognome text CONSTRAINT ncc_conducenti_cognome
        CHECK (cognome IS NULL OR (char_length(btrim(cognome)) BETWEEN 1 AND 120 AND cognome !~ '[[:cntrl:]]')),
      ADD COLUMN nome_proprio text CONSTRAINT ncc_conducenti_nome_proprio
        CHECK (nome_proprio IS NULL OR (char_length(nome_proprio) <= 120 AND nome_proprio !~ '[[:cntrl:]]')),
      ADD COLUMN percentuale_part_time numeric(5, 2) CONSTRAINT ncc_conducenti_percentuale
        CHECK (percentuale_part_time IS NULL OR (percentuale_part_time > 0 AND percentuale_part_time < 100)),
      ADD COLUMN residenza_id uuid CONSTRAINT ncc_conducenti_residenza REFERENCES public.ncc_residenze (id) ON DELETE RESTRICT;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                  WHERE attrelid = pg_catalog.to_regclass('public.ncc_servizi') AND attname = 'viaggio_id' AND NOT attisdropped) THEN
    ALTER TABLE public.ncc_servizi ADD COLUMN viaggio_id uuid;
    CREATE INDEX ncc_servizi_viaggio ON public.ncc_servizi (viaggio_id) WHERE viaggio_id IS NOT NULL;
  END IF;
END $ncc$;
--> statement-breakpoint
SELECT registro.sorveglia('public.ncc_residenze', ARRAY['id'], NULL, NULL, true, '{}', ARRAY['aggiornato_il']);
--> statement-breakpoint
SELECT registro.sorveglia('public.ncc_conducenti', ARRAY['id'], 'ncc_conducente', 'id', false,
  ARRAY['part_time', 'minuti_giornalieri', 'residenza_fuori_sede', 'attivo', 'percentuale_part_time', 'residenza_id'], ARRAY['aggiornato_il']);
--> statement-breakpoint
-- I dati come cerbero_owner, solo se la tabella è già sua (su un database
-- appena creato è ancora di chi migra) e se può già usare lo schema.
DO $come$ BEGIN
  IF pg_catalog.to_regrole('cerbero_owner') IS NOT NULL THEN
    IF pg_catalog.has_schema_privilege('cerbero_owner', 'public', 'USAGE')
       AND EXISTS (SELECT 1 FROM pg_catalog.pg_class c
                    WHERE c.oid = pg_catalog.to_regclass('public.ncc_conducenti')
                      AND c.relowner = pg_catalog.to_regrole('cerbero_owner')) THEN
      EXECUTE 'SET LOCAL ROLE cerbero_owner';
    END IF;
  END IF;
END $come$;
--> statement-breakpoint
-- Cognome e nome dal nome intero «Cognome Nome» (l'ultima parola è il nome),
-- la percentuale dai minuti al giorno su 6h40. Solo dove manca il cognome:
-- rilanciata, non tocca quello che l'amministratore ha corretto, e sistema i
-- conducenti scritti dal codice di prima durante il rilascio.
UPDATE public.ncc_conducenti SET
  cognome      = CASE WHEN btrim(nome) ~ '\s' THEN regexp_replace(btrim(nome), '\s+\S+$', '') ELSE btrim(nome) END,
  nome_proprio = CASE WHEN btrim(nome) ~ '\s' THEN substring(btrim(nome) FROM '\S+$') ELSE '' END,
  percentuale_part_time = CASE WHEN part_time AND minuti_giornalieri IS NOT NULL
                               THEN least(99.99, greatest(0.01, round(minuti_giornalieri * 100.0 / 400, 2))) END
 WHERE cognome IS NULL;
--> statement-breakpoint
RESET ROLE;
