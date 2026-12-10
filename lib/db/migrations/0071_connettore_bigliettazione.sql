-- ════════════════════════════════════════════════════════════════════════
-- 0071 — Il connettore della bigliettazione (tappa 7.43)
-- ────────────────────────────────────────────────────────────────────────
-- La polimetrica della bigliettazione (0055) entra anche senza file. Un
-- programma su un computer dell'azienda che vede il database della
-- bigliettazione (artifacts/transitintel/public/strumenti/
-- connettore-bigliettazione.ps1) chiede a Cerbero ogni pochi secondi se c'è
-- da leggere. Quando qualcuno preme «Aggiorna dalla bigliettazione» fa le due
-- letture della polimetrica, scritte nel programma, e manda i due file.
-- Cerbero non gli manda mai istruzioni SQL.
-- Una riga sola:
--   chiave_hash     lo sha256 della chiave del connettore. La chiave si vede
--                   una volta sola, dentro lo script scaricato; una chiave
--                   nuova sostituisce la vecchia
--   richiesta_*     l'aggiornamento chiesto e non ancora finito: chi, quando,
--                   e quando il connettore l'ha preso in carico (presa_il)
--   esito_*         com'è andato l'ultimo
--   visto_*         l'ultima volta che il connettore si è fatto sentire, da
--                   quale computer e con quale versione
-- Nel registro delle modifiche coi valori; la chiave solo come nome, e
-- l'ultimo contatto (al più uno al minuto) resta fuori.
-- ════════════════════════════════════════════════════════════════════════
DO $connettore$
BEGIN
  IF pg_catalog.to_regclass('public.connettore_bigliettazione') IS NULL THEN
    CREATE TABLE public.connettore_bigliettazione (
      unica           boolean PRIMARY KEY DEFAULT true CONSTRAINT connettore_bigliettazione_unica CHECK (unica),
      chiave_hash     text NOT NULL CONSTRAINT connettore_bigliettazione_chiave_hash CHECK (chiave_hash ~ '^[0-9a-f]{64}$'),
      creata_il       timestamptz NOT NULL DEFAULT now(),
      creata_da       uuid REFERENCES public.users(id) ON DELETE SET NULL,
      richiesta_id    uuid,
      richiesta_il    timestamptz,
      richiesta_da    uuid REFERENCES public.users(id) ON DELETE SET NULL,
      presa_il        timestamptz,
      esito           text CONSTRAINT connettore_bigliettazione_esito CHECK (esito IN ('ok', 'errore')),
      esito_il        timestamptz,
      esito_testo     text CONSTRAINT connettore_bigliettazione_esito_testo CHECK (char_length(esito_testo) BETWEEN 1 AND 1000 AND esito_testo !~ '[[:cntrl:]]'),
      visto_il        timestamptz,
      visto_computer  text CONSTRAINT connettore_bigliettazione_visto_computer CHECK (char_length(visto_computer) BETWEEN 1 AND 64 AND visto_computer !~ '[[:cntrl:]]'),
      visto_versione  text CONSTRAINT connettore_bigliettazione_visto_versione CHECK (char_length(visto_versione) BETWEEN 1 AND 20 AND visto_versione !~ '[[:cntrl:]]'),
      CONSTRAINT connettore_bigliettazione_richiesta CHECK ((richiesta_id IS NULL) = (richiesta_il IS NULL)),
      CONSTRAINT connettore_bigliettazione_presa CHECK (presa_il IS NULL OR richiesta_id IS NOT NULL),
      CONSTRAINT connettore_bigliettazione_esito_il CHECK ((esito IS NULL) = (esito_il IS NULL))
    );
  END IF;
  IF pg_catalog.to_regrole('cerbero_owner') IS NOT NULL THEN
    ALTER TABLE public.connettore_bigliettazione OWNER TO cerbero_owner;
  END IF;
END $connettore$;
--> statement-breakpoint
SELECT registro.sorveglia('public.connettore_bigliettazione', ARRAY['unica'], NULL, NULL, true, '{}',
                          ARRAY['visto_il', 'visto_computer', 'visto_versione'], ARRAY['chiave_hash']);
