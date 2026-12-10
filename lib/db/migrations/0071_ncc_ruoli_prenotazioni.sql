-- ════════════════════════════════════════════════════════════════════════
-- 0071 — NCC: i ruoli per utente, le prenotazioni, gli incarichi, i documenti
-- ────────────────────────────────────────────────────────────────────────
--   users.ncc          i ruoli del Noleggio con conducente dell'utente:
--                      sales, operations, accounting. L'area ncc non viene
--                      più dai ruoli aziendali: si attiva utente per utente da
--                      Utenti e accessi (lib/permessi, AREE_PER_UTENTE);
--   ncc_prenotazioni   i servizi venduti (Sales): giorni e orari (minuti dalla
--                      mezzanotte, come in ncc_servizi), cliente, destinazione,
--                      descrizione, note, conducenti consigliati, prezzo di
--                      vendita. Al più 31 giorni;
--   ncc_incarichi      l'assegnazione ufficiale (Operations): un conducente e
--                      la sua vettura per prenotazione, anche più di uno;
--   ncc_documenti      i PDF allegati a una prenotazione o a un incarico
--                      (al più 10 MB l'uno), nel database come i file dei
--                      dati aperti (0037).
-- Il numero dei conducenti consigliati e la dimensione del file rispetto al
-- contenuto li controlla l'API: nei vincoli entrano solo le funzioni ammesse
-- (scripts/ruoli-regole.mjs).
-- Chi ha il ruolo aziendale Amministrazione apriva l'area ncc dalla matrice
-- dei ruoli: tiene l'accesso col ruolo Accounting, il più vicino a quello che
-- faceva (il consuntivo), e l'amministratore lo cambia da Utenti e accessi.
-- Compatibile col codice di prima: la colonna nuova ha un default e il
-- codice di prima non la legge.
-- ════════════════════════════════════════════════════════════════════════
DO $utenti$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute
                  WHERE attrelid = pg_catalog.to_regclass('public.users') AND attname = 'ncc'
                    AND attnum > 0 AND NOT attisdropped) THEN
    ALTER TABLE public.users ADD COLUMN ncc text[] NOT NULL DEFAULT '{}'::text[];
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint
                  WHERE conrelid = pg_catalog.to_regclass('public.users') AND conname = 'users_ncc_validi') THEN
    ALTER TABLE public.users ADD CONSTRAINT users_ncc_validi
      CHECK (ncc <@ ARRAY['sales', 'operations', 'accounting']::text[]);
  END IF;
END $utenti$;
--> statement-breakpoint
DO $ncc$
BEGIN
  IF pg_catalog.to_regclass('public.ncc_prenotazioni') IS NULL THEN
    CREATE TABLE public.ncc_prenotazioni (
      id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      dal           date NOT NULL,
      ora_inizio    smallint NOT NULL CONSTRAINT ncc_prenotazioni_ora_inizio CHECK (ora_inizio BETWEEN 0 AND 1439),
      al            date NOT NULL,
      ora_fine      smallint NOT NULL CONSTRAINT ncc_prenotazioni_ora_fine CHECK (ora_fine BETWEEN 0 AND 1439),
      cliente       text CONSTRAINT ncc_prenotazioni_cliente
                      CHECK (char_length(btrim(cliente)) BETWEEN 1 AND 120 AND cliente !~ '[[:cntrl:]]'),
      destinazione  text NOT NULL CONSTRAINT ncc_prenotazioni_destinazione
                      CHECK (char_length(btrim(destinazione)) BETWEEN 1 AND 120 AND destinazione !~ '[[:cntrl:]]'),
      descrizione   text CONSTRAINT ncc_prenotazioni_descrizione CHECK (char_length(descrizione) <= 2000),
      note          text CONSTRAINT ncc_prenotazioni_note CHECK (char_length(note) <= 2000),
      prezzo        numeric(10, 2) CONSTRAINT ncc_prenotazioni_prezzo CHECK (prezzo >= 0),
      conducenti_consigliati uuid[] NOT NULL DEFAULT '{}'::uuid[],
      annullata_il  timestamptz,
      creata_da     uuid,
      creato_il     timestamptz NOT NULL DEFAULT now(),
      aggiornato_il timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ncc_prenotazioni_periodo CHECK (al > dal OR (al = dal AND ora_fine > ora_inizio)),
      CONSTRAINT ncc_prenotazioni_durata CHECK (al - dal <= 30)
    );
    CREATE INDEX ncc_prenotazioni_dal ON public.ncc_prenotazioni (dal);
    IF pg_catalog.to_regrole('cerbero_owner') IS NOT NULL THEN
      ALTER TABLE public.ncc_prenotazioni OWNER TO cerbero_owner;
    END IF;
  END IF;
  IF pg_catalog.to_regclass('public.ncc_incarichi') IS NULL THEN
    CREATE TABLE public.ncc_incarichi (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      prenotazione_id uuid NOT NULL REFERENCES public.ncc_prenotazioni (id) ON DELETE RESTRICT,
      conducente_id   uuid NOT NULL REFERENCES public.ncc_conducenti (id) ON DELETE RESTRICT,
      vettura         text NOT NULL CONSTRAINT ncc_incarichi_vettura
                        CHECK (char_length(btrim(vettura)) BETWEEN 1 AND 40 AND vettura !~ '[[:cntrl:]]'),
      nota            text CONSTRAINT ncc_incarichi_nota CHECK (char_length(nota) <= 500),
      assegnato_da    uuid,
      assegnato_il    timestamptz NOT NULL DEFAULT now(),
      aggiornato_il   timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT ncc_incarichi_uno_per_conducente UNIQUE (prenotazione_id, conducente_id)
    );
    CREATE INDEX ncc_incarichi_conducente ON public.ncc_incarichi (conducente_id);
    IF pg_catalog.to_regrole('cerbero_owner') IS NOT NULL THEN
      ALTER TABLE public.ncc_incarichi OWNER TO cerbero_owner;
    END IF;
  END IF;
  IF pg_catalog.to_regclass('public.ncc_documenti') IS NULL THEN
    CREATE TABLE public.ncc_documenti (
      id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      prenotazione_id uuid NOT NULL REFERENCES public.ncc_prenotazioni (id) ON DELETE RESTRICT,
      incarico_id     uuid REFERENCES public.ncc_incarichi (id) ON DELETE SET NULL,
      nome            text NOT NULL CONSTRAINT ncc_documenti_nome
                        CHECK (char_length(btrim(nome)) BETWEEN 1 AND 200 AND nome !~ '[[:cntrl:]]'),
      byte            integer NOT NULL CONSTRAINT ncc_documenti_byte CHECK (byte BETWEEN 1 AND 10485760),
      impronta        text NOT NULL CONSTRAINT ncc_documenti_impronta CHECK (impronta ~ '^[0-9a-f]{64}$'),
      contenuto       bytea NOT NULL,
      caricato_da     uuid,
      caricato_il     timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX ncc_documenti_prenotazione ON public.ncc_documenti (prenotazione_id);
    IF pg_catalog.to_regrole('cerbero_owner') IS NOT NULL THEN
      ALTER TABLE public.ncc_documenti OWNER TO cerbero_owner;
    END IF;
  END IF;
END $ncc$;
--> statement-breakpoint
-- La regola di public.users nel registro: quella della 0016, con il valore anche dei ruoli NCC.
SELECT registro.sorveglia('public.users', ARRAY['id'], 'utente', 'id', false,
  ARRAY['role', 'permissions', 'ruoli', 'accesso_di_prima', 'dati_sanitari', 'analisi', 'depositi', 'depositi_visibili', 'ncc'],
  ARRAY['password_hash', 'mfa\_segreto', 'mfa\_recupero%', 'mfa\_ultimo\_passo', 'mfa\_errori', 'mfa\_bloccata\_fino',
        'mfa\_obbligatoria', 'last_login_at', 'sessione_versione', 'dispositivi_versione', 'password_controllata']);
--> statement-breakpoint
-- Cliente, destinazione, descrizione e note possono dire chi viaggia: nel
-- registro solo che sono cambiati, coi valori dei giorni, del prezzo e dello stato.
SELECT registro.sorveglia('public.ncc_prenotazioni', ARRAY['id'], NULL, NULL, false,
  ARRAY['dal', 'al', 'prezzo', 'annullata_il'], ARRAY['aggiornato_il']);
--> statement-breakpoint
SELECT registro.sorveglia('public.ncc_incarichi', ARRAY['id'], 'ncc_conducente', 'conducente_id', false,
  ARRAY['prenotazione_id', 'vettura'], ARRAY['aggiornato_il']);
--> statement-breakpoint
-- Del file nel registro non entra il contenuto: chi l'ha caricato, dove, quanto pesa.
SELECT registro.sorveglia('public.ncc_documenti', ARRAY['id'], NULL, NULL, false,
  ARRAY['prenotazione_id', 'incarico_id', 'byte'], ARRAY['contenuto']);
--> statement-breakpoint
-- I dati come cerbero_owner, solo se la tabella è già sua (su un database
-- appena creato è ancora di chi migra) e se può già usare lo schema.
DO $come$ BEGIN
  IF pg_catalog.to_regrole('cerbero_owner') IS NOT NULL THEN
    IF pg_catalog.has_schema_privilege('cerbero_owner', 'public', 'USAGE')
       AND EXISTS (SELECT 1 FROM pg_catalog.pg_class c
                    WHERE c.oid = pg_catalog.to_regclass('public.users')
                      AND c.relowner = pg_catalog.to_regrole('cerbero_owner')) THEN
      EXECUTE 'SET LOCAL ROLE cerbero_owner';
    END IF;
  END IF;
END $come$;
--> statement-breakpoint
-- Chi apriva l'area dal ruolo Amministrazione la tiene come Accounting. Solo
-- chi non ha ancora ruoli NCC: non tocca quelli che l'amministratore ha già
-- scelto (la migrazione gira una volta, ma un database rimesso a mano no).
UPDATE public.users SET ncc = ARRAY['accounting']::text[]
 WHERE 'amministrazione' = ANY (ruoli) AND role <> 'admin' AND ncc = '{}'::text[];
--> statement-breakpoint
RESET ROLE;
