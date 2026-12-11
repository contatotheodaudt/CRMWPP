-- ============================================================
-- 040_campaign_consent_and_sends
--
-- Fase 1 do WhatsApp oficial para campanhas. Duas tabelas e uma função:
--
--   1. `contact_consent_events` — histórico de consentimento por
--      contato. Só recebe INSERT (nunca UPDATE), então cada opt-in e
--      cada opt-out ficam registrados com origem e data. O estado atual
--      de um contato é o evento mais recente de cada tipo:
--        * `marketing`     — aceita receber campanhas;
--        * `transactional` — tem relação de compra (ex.: checkout da
--          Hubla), então pode receber mensagens de utilidade.
--      Quem responde SAIR, PARAR ou CANCELAR ganha um evento
--      `marketing` / `opt_out` gravado pelo webhook.
--
--   2. `campaign_sends` — um registro por tentativa de envio feita pelo
--      endpoint `POST /api/campaigns/send-template`, com `campaign_id`
--      e `action_id`. Tentativas bloqueadas (sem opt-in, limite,
--      qualidade) também ficam registradas, com o motivo.
--
--   3. `claim_campaign_send()` — reserva a vaga de um envio dentro do
--      limite diário da campanha. A contagem e o INSERT acontecem na
--      mesma transação, sob um advisory lock por campanha, para que
--      duas chamadas simultâneas não passem juntas do limite. Também
--      impede repetir o mesmo `action_id` para o mesmo contato.
--
-- RLS: membros da conta leem; a escrita é só pelo service role (o
-- endpoint de campanhas e o webhook), que ignora RLS. Não há policy de
-- INSERT/UPDATE/DELETE de propósito.
--
-- Idempotente — pode rodar mais de uma vez.
-- ============================================================

-- ============================================================
-- 1. Consentimento
-- ============================================================
CREATE TABLE IF NOT EXISTS contact_consent_events (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  contact_id  uuid NOT NULL REFERENCES contacts(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('marketing', 'transactional')),
  status      text NOT NULL CHECK (status IN ('opt_in', 'opt_out')),
  source      text NOT NULL CHECK (
    source IN ('checkout_hubla', 'formulario', 'whatsapp_inbound', 'importacao')
  ),
  -- Palavra que disparou o opt-out (SAIR, PARAR, CANCELAR), quando houver.
  keyword     text,
  -- Campanha/ação que informou o consentimento, quando veio pelo endpoint.
  campaign_id text,
  action_id   text,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Leitura típica: "último evento de cada tipo deste contato".
CREATE INDEX IF NOT EXISTS contact_consent_events_contact_idx
  ON contact_consent_events (account_id, contact_id, kind, created_at DESC);

ALTER TABLE contact_consent_events ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS contact_consent_events_select ON contact_consent_events;
CREATE POLICY contact_consent_events_select ON contact_consent_events FOR SELECT
  USING (is_account_member(account_id));

-- ============================================================
-- 2. Registro de envios de campanha
-- ============================================================
CREATE TABLE IF NOT EXISTS campaign_sends (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id          uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  campaign_id         text NOT NULL,
  action_id           text NOT NULL,
  -- Nulo quando o envio foi bloqueado antes de existir um contato.
  contact_id          uuid REFERENCES contacts(id) ON DELETE SET NULL,
  -- Telefone só com dígitos, para auditoria mesmo sem contato.
  phone               text NOT NULL,
  template_name       text NOT NULL,
  template_language   text,
  template_category   text,
  -- pending: vaga reservada, envio em andamento
  -- sent:    aceito pela Meta
  -- failed:  a Meta recusou ou o envio expirou
  -- blocked: barrado pelas regras (ver block_reason)
  status              text NOT NULL CHECK (
    status IN ('pending', 'sent', 'failed', 'blocked')
  ),
  block_reason        text,
  error               text,
  whatsapp_message_id text,
  message_id          uuid REFERENCES messages(id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now()
);

-- Contagem do limite diário: envios da campanha no dia.
CREATE INDEX IF NOT EXISTS campaign_sends_campaign_day_idx
  ON campaign_sends (account_id, campaign_id, created_at DESC);

-- Um `action_id` não manda duas vezes para o mesmo contato. Envios que
-- falharam ou foram bloqueados ficam fora do índice, então podem ser
-- tentados de novo.
CREATE UNIQUE INDEX IF NOT EXISTS campaign_sends_action_contact_uniq
  ON campaign_sends (account_id, campaign_id, action_id, contact_id)
  WHERE status IN ('pending', 'sent');

ALTER TABLE campaign_sends ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS campaign_sends_select ON campaign_sends;
CREATE POLICY campaign_sends_select ON campaign_sends FOR SELECT
  USING (is_account_member(account_id));

-- ============================================================
-- 3. Reserva de vaga dentro do limite diário
--
-- Retorna um jsonb com `outcome`:
--   'claimed'   — vaga reservada; `id` é a linha `pending` criada
--   'duplicate' — este action_id já foi (ou está sendo) enviado a este
--                 contato; vêm `id`, `status` e `whatsapp_message_id`
--   'cap'       — a campanha já atingiu o limite do dia; vem `count`
--
-- O "dia" é o dia civil em `p_timezone` (padrão: horário de Brasília).
-- Linhas `pending` com mais de 10 minutos são de requisições que
-- morreram no meio; viram `failed` para não segurar a vaga para sempre.
-- ============================================================
CREATE OR REPLACE FUNCTION public.claim_campaign_send(
  p_account_id        uuid,
  p_campaign_id       text,
  p_action_id         text,
  p_contact_id        uuid,
  p_phone             text,
  p_template_name     text,
  p_template_language text,
  p_template_category text,
  p_daily_cap         integer,
  p_timezone          text DEFAULT 'America/Sao_Paulo'
)
RETURNS jsonb AS $$
DECLARE
  v_day_start timestamptz;
  v_existing  campaign_sends%ROWTYPE;
  v_count     integer;
  v_id        uuid;
BEGIN
  -- Serializa as chamadas da mesma campanha até o fim da transação.
  PERFORM pg_advisory_xact_lock(
    hashtextextended(p_account_id::text || ':' || p_campaign_id, 0)
  );

  UPDATE campaign_sends
     SET status = 'failed',
         error = 'expirado: envio não foi concluído',
         updated_at = now()
   WHERE account_id = p_account_id
     AND campaign_id = p_campaign_id
     AND status = 'pending'
     AND created_at < now() - interval '10 minutes';

  SELECT * INTO v_existing
    FROM campaign_sends
   WHERE account_id = p_account_id
     AND campaign_id = p_campaign_id
     AND action_id = p_action_id
     AND contact_id = p_contact_id
     AND status IN ('pending', 'sent')
   LIMIT 1;

  IF FOUND THEN
    RETURN jsonb_build_object(
      'outcome', 'duplicate',
      'id', v_existing.id,
      'status', v_existing.status,
      'whatsapp_message_id', v_existing.whatsapp_message_id
    );
  END IF;

  v_day_start := date_trunc('day', now() AT TIME ZONE p_timezone)
                 AT TIME ZONE p_timezone;

  SELECT count(*) INTO v_count
    FROM campaign_sends
   WHERE account_id = p_account_id
     AND campaign_id = p_campaign_id
     AND status IN ('pending', 'sent')
     AND created_at >= v_day_start;

  IF v_count >= p_daily_cap THEN
    RETURN jsonb_build_object('outcome', 'cap', 'count', v_count);
  END IF;

  INSERT INTO campaign_sends (
    account_id, campaign_id, action_id, contact_id, phone,
    template_name, template_language, template_category, status
  ) VALUES (
    p_account_id, p_campaign_id, p_action_id, p_contact_id, p_phone,
    p_template_name, p_template_language, p_template_category, 'pending'
  )
  RETURNING id INTO v_id;

  RETURN jsonb_build_object('outcome', 'claimed', 'id', v_id, 'count', v_count + 1);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- Só o service role chama esta função (o endpoint de campanhas). Sem
-- isto, qualquer usuário logado poderia reservar vagas em nome de
-- outra conta, já que a função é SECURITY DEFINER.
REVOKE ALL ON FUNCTION public.claim_campaign_send(
  uuid, text, text, uuid, text, text, text, text, integer, text
) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_campaign_send(
  uuid, text, text, uuid, text, text, text, text, integer, text
) TO service_role;
