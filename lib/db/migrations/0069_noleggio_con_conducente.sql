-- ════════════════════════════════════════════════════════════════════════
-- 0069 — Noleggio con conducente (NCC): servizi, conducenti, tariffe
-- ────────────────────────────────────────────────────────────────────────
-- La sezione NCC sostituisce il foglio aziendale con un foglio per mese. Il
-- costo di un servizio non si salva mentre il mese è aperto: lo calcola
-- l'API (artifacts/api-server/src/lib/ncc/calcolo.ts) con le tariffe in
-- vigore quel giorno. Alla chiusura del mese si congela in ncc_mesi.
--   ncc_parametri   un insieme di tariffe e regole per data di validità: un
--                   aumento vale da un giorno e non riscrive i mesi chiusi.
--                   `dati` è il JSON di ParametriNcc (lib/ncc/regole.ts),
--                   controllato dall'API prima di scrivere;
--   ncc_conducenti  chi fa i servizi NCC: il contratto per il costo
--                   (part-time e minuti giornalieri, residenza di servizio
--                   fuori sede = trasferta) e, se c'è, il collegamento
--                   all'anagrafica del personale. `chiave` è il nome ridotto
--                   (senza accenti e maiuscole): l'import ci riconosce lo
--                   stesso conducente scritto in modi diversi;
--   ncc_localita    frazioni, località, comuni soppressi ed estero scritti
--                   nei servizi, col comune e la provincia (l'inoperoso
--                   dipende dalla provincia). Si allunga dall'app;
--   ncc_servizi     un servizio: chi, quando, dove, i tempi, le spese. Una
--                   giornata di un viaggio di più giorni non ha orari.
--                   `origine_rif` (foglio!riga) rende l'import ripetibile;
--                   `costo_foglio` è il costo che mostrava il foglio, per il
--                   confronto;
--   ncc_mesi        i mesi chiusi, coi costi congelati servizio per servizio.
-- Un'installazione nuova parte vuota: tariffe e regole le scrive
-- l'amministratore.
-- ════════════════════════════════════════════════════════════════════════
DO $ncc$
BEGIN
  IF pg_catalog.to_regclass('public.ncc_parametri') IS NULL THEN
    CREATE TABLE public.ncc_parametri (
      valido_dal    date PRIMARY KEY,
      dati          jsonb NOT NULL,
      aggiornato_il timestamptz NOT NULL DEFAULT now()
    );
  END IF;
  IF pg_catalog.to_regclass('public.ncc_conducenti') IS NULL THEN
    CREATE TABLE public.ncc_conducenti (
      id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      nome                 text NOT NULL CONSTRAINT ncc_conducenti_nome
                             CHECK (char_length(btrim(nome)) BETWEEN 1 AND 120 AND nome !~ '[[:cntrl:]]'),
      chiave               text NOT NULL CONSTRAINT ncc_conducenti_chiave CHECK (char_length(chiave) BETWEEN 1 AND 120),
      driver_id            uuid CONSTRAINT ncc_conducenti_driver REFERENCES public.roster_drivers (id) ON DELETE SET NULL,
      part_time            boolean NOT NULL DEFAULT false,
      minuti_giornalieri   smallint CONSTRAINT ncc_conducenti_minuti
                             CHECK (minuti_giornalieri IS NULL OR minuti_giornalieri BETWEEN 1 AND 1440),
      residenza_fuori_sede boolean NOT NULL DEFAULT true,
      attivo               boolean NOT NULL DEFAULT true,
      aggiornato_il        timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ncc_conducenti_chiave_unica UNIQUE (chiave)
    );
  END IF;
  IF pg_catalog.to_regclass('public.ncc_localita') IS NULL THEN
    CREATE TABLE public.ncc_localita (
      chiave        text PRIMARY KEY CONSTRAINT ncc_localita_chiave CHECK (char_length(chiave) BETWEEN 1 AND 200),
      testo         text NOT NULL CONSTRAINT ncc_localita_testo
                      CHECK (char_length(btrim(testo)) BETWEEN 1 AND 200 AND testo !~ '[[:cntrl:]]'),
      comune        text NOT NULL CONSTRAINT ncc_localita_comune
                      CHECK (char_length(btrim(comune)) BETWEEN 1 AND 120 AND comune !~ '[[:cntrl:]]'),
      provincia     text NOT NULL CONSTRAINT ncc_localita_provincia CHECK (provincia ~ '^[A-Z]{2}$'),
      nota          text NOT NULL DEFAULT '' CONSTRAINT ncc_localita_nota CHECK (char_length(nota) <= 200 AND nota !~ '[[:cntrl:]]'),
      aggiornato_il timestamptz NOT NULL DEFAULT now()
    );
  END IF;
  IF pg_catalog.to_regclass('public.ncc_servizi') IS NULL THEN
    CREATE TABLE public.ncc_servizi (
      id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      data                 date NOT NULL,
      conducente_id        uuid NOT NULL CONSTRAINT ncc_servizi_conducente REFERENCES public.ncc_conducenti (id) ON DELETE RESTRICT,
      destinazione         text NOT NULL DEFAULT '' CONSTRAINT ncc_servizi_destinazione
                             CHECK (char_length(destinazione) <= 200 AND destinazione !~ '[[:cntrl:]]'),
      inizio               smallint CONSTRAINT ncc_servizi_inizio CHECK (inizio BETWEEN 0 AND 1439),
      fine                 smallint CONSTRAINT ncc_servizi_fine CHECK (fine BETWEEN 0 AND 1439),
      pre_turno            smallint NOT NULL DEFAULT 0 CONSTRAINT ncc_servizi_pre CHECK (pre_turno BETWEEN 0 AND 1440),
      guida                smallint NOT NULL DEFAULT 0 CONSTRAINT ncc_servizi_guida CHECK (guida BETWEEN 0 AND 1440),
      altre_mansioni       smallint NOT NULL DEFAULT 0 CONSTRAINT ncc_servizi_altre CHECK (altre_mansioni BETWEEN 0 AND 1440),
      post_turno           smallint NOT NULL DEFAULT 0 CONSTRAINT ncc_servizi_post CHECK (post_turno BETWEEN 0 AND 1440),
      pasti                smallint NOT NULL DEFAULT 0 CONSTRAINT ncc_servizi_pasti CHECK (pasti BETWEEN 0 AND 5),
      pasto_ricevuta       numeric(8, 2) CONSTRAINT ncc_servizi_pasto CHECK (pasto_ricevuta >= 0),
      spese_con_ricevuta   numeric(9, 2) NOT NULL DEFAULT 0 CONSTRAINT ncc_servizi_spese_con CHECK (spese_con_ricevuta >= 0),
      spese_senza_ricevuta numeric(9, 2) NOT NULL DEFAULT 0 CONSTRAINT ncc_servizi_spese_senza CHECK (spese_senza_ricevuta >= 0),
      giornata_viaggio     boolean NOT NULL DEFAULT false,
      azienda_fatturatrice text CONSTRAINT ncc_servizi_azienda
                             CHECK (azienda_fatturatrice IS NULL OR (char_length(azienda_fatturatrice) <= 120 AND azienda_fatturatrice !~ '[[:cntrl:]]')),
      nota                 text NOT NULL DEFAULT '' CONSTRAINT ncc_servizi_nota CHECK (char_length(nota) <= 500 AND nota !~ '[[:cntrl:]]'),
      origine              text NOT NULL DEFAULT 'manuale' CONSTRAINT ncc_servizi_origine CHECK (origine IN ('manuale', 'import')),
      origine_rif          text CONSTRAINT ncc_servizi_origine_rif CHECK (origine_rif IS NULL OR char_length(origine_rif) <= 80),
      costo_foglio         numeric(10, 2),
      verificato_il        timestamptz,
      aggiornato_il        timestamptz NOT NULL DEFAULT now(),
      -- un servizio ha inizio e fine; solo la giornata di un viaggio di più giorni no
      CONSTRAINT ncc_servizi_orari CHECK (giornata_viaggio OR (inizio IS NOT NULL AND fine IS NOT NULL)),
      CONSTRAINT ncc_servizi_origine_unica UNIQUE (origine_rif)
    );
    CREATE INDEX ncc_servizi_data ON public.ncc_servizi (data);
    CREATE INDEX ncc_servizi_conducente_data ON public.ncc_servizi (conducente_id, data);
  END IF;
  IF pg_catalog.to_regclass('public.ncc_mesi') IS NULL THEN
    CREATE TABLE public.ncc_mesi (
      mese      text PRIMARY KEY CONSTRAINT ncc_mesi_mese CHECK (mese ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
      -- i costi del mese al momento della chiusura, servizio per servizio
      costi     jsonb NOT NULL,
      chiuso_il timestamptz NOT NULL DEFAULT now()
    );
  END IF;
  IF pg_catalog.to_regrole('cerbero_owner') IS NOT NULL THEN
    ALTER TABLE public.ncc_parametri OWNER TO cerbero_owner;
    ALTER TABLE public.ncc_conducenti OWNER TO cerbero_owner;
    ALTER TABLE public.ncc_localita OWNER TO cerbero_owner;
    ALTER TABLE public.ncc_servizi OWNER TO cerbero_owner;
    ALTER TABLE public.ncc_mesi OWNER TO cerbero_owner;
  END IF;
END $ncc$;
--> statement-breakpoint
SELECT registro.sorveglia('public.ncc_parametri', ARRAY['valido_dal'], NULL, NULL, true, '{}', ARRAY['aggiornato_il']);
--> statement-breakpoint
SELECT registro.sorveglia('public.ncc_localita', ARRAY['chiave'], NULL, NULL, true, '{}', ARRAY['aggiornato_il']);
--> statement-breakpoint
SELECT registro.sorveglia('public.ncc_conducenti', ARRAY['id'], 'ncc_conducente', 'id', false,
  ARRAY['part_time', 'minuti_giornalieri', 'residenza_fuori_sede', 'attivo'], ARRAY['aggiornato_il']);
--> statement-breakpoint
SELECT registro.sorveglia('public.ncc_servizi', ARRAY['id'], 'ncc_conducente', 'conducente_id', false,
  ARRAY['data', 'giornata_viaggio', 'origine', 'verificato_il'], ARRAY['aggiornato_il']);
--> statement-breakpoint
SELECT registro.sorveglia('public.ncc_mesi', ARRAY['mese'], NULL, NULL, false, ARRAY['mese', 'chiuso_il'], '{}');
