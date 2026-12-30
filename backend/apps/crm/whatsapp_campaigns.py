"""
Optimiza-CRM – WhatsApp marketing campaigns (Meta Cloud API)

Rules that protect the business number's quality rating:
  * Only approved Meta templates are sent (free text is not delivered to cold contacts).
  * Only customers with an explicit WhatsApp opt-in, and never after an opt-out.
  * Frequency cap: at most one campaign per customer every FREQUENCY_CAP_DAYS days.
  * One WhatsAppCampaignRecipient row per customer → sends are idempotent and resumable.

Copyright (c) 2024-2025 Nelson Alvarez / OptimizaPro
"""

import json
import logging
import re
import threading
import time
import urllib.error
import urllib.request
from datetime import timedelta

from django.db import close_old_connections
from django.utils import timezone

logger = logging.getLogger(__name__)

FREQUENCY_CAP_DAYS = 7
SEND_INTERVAL_SECONDS = 0.2          # ~5 msg/s, well under Meta's throughput limits
STALE_SENDING_MINUTES = 3            # a "sending" campaign without progress for this long can be resumed
# Quality guard: pause automatically before Meta degrades the number
PAUSE_MIN_PROCESSED   = 10      # evaluate the failure rate after this many sends
PAUSE_FAILURE_RATE    = 0.20    # pause above 20 % failures
PAUSE_ECOSYSTEM_LIMIT = 3       # 131049 = "not delivered to maintain healthy ecosystem engagement"
# Errors that will make every following message fail too → pause immediately
FATAL_ERROR_CODES = {
    "190",     # invalid / expired access token
    "131031",  # business account locked
    "131042",  # payment issue on the WhatsApp Business Account
    "131048",  # spam rate limit hit
    "130429",  # throughput rate limit hit
    "132001",  # template does not exist / not approved in this language
    "132015",  # template paused for low quality
    "132016",  # template disabled
    "368",     # temporarily blocked for policy violations
}
DEFAULT_COUNTRY_CODE = "502"         # Guatemala — used for numbers saved without country code
LOCAL_NUMBER_LENGTH = 8

PARAM_SOURCES = {
    "nombre":   "Nombre del cliente",
    "empresa":  "Empresa",
    "segmento": "Segmento",
    "texto":    "Texto fijo",
}
_FALLBACKS = {"nombre": "cliente", "empresa": "tu empresa", "segmento": "cliente"}
_VAR_RE = re.compile(r"\{\{\s*(\d+)\s*\}\}")


# ─── Phones ──────────────────────────────────────────────────────────────────

def _digits(value: str) -> str:
    return "".join(ch for ch in (value or "") if ch.isdigit())


def normalize_phone(org, raw: str) -> str:
    """Digits-only international number for Meta, or '' when unusable."""
    d = _digits(raw)
    if d.startswith("00"):
        d = d[2:]
    if len(d) == LOCAL_NUMBER_LENGTH:
        cc = _digits(str((getattr(org, "settings", None) or {}).get("default_country_code", ""))) or DEFAULT_COUNTRY_CODE
        d = cc + d
    return d if 10 <= len(d) <= 15 else ""


# ─── Templates ───────────────────────────────────────────────────────────────

def template_variables(template) -> dict:
    """{"header": [1], "body": [1, 2]} — variable numbers used by the template."""
    out = {"header": [], "body": []}
    for comp in template.components or []:
        ctype = (comp.get("type") or "").upper()
        if ctype in ("HEADER", "BODY"):
            nums = sorted({int(n) for n in _VAR_RE.findall(comp.get("text") or "")})
            out[ctype.lower()] = nums
    return out


def template_unsupported_reason(template) -> str:
    """Why a template cannot be used for campaigns yet ('' if it can)."""
    for comp in template.components or []:
        ctype = (comp.get("type") or "").upper()
        if ctype == "HEADER" and (comp.get("format") or "TEXT").upper() != "TEXT":
            return "La plantilla tiene un encabezado multimedia; por ahora solo se admiten encabezados de texto."
        if ctype == "BUTTONS":
            for b in comp.get("buttons") or []:
                if (b.get("type") or "").upper() == "URL" and _VAR_RE.search(b.get("url") or ""):
                    return "La plantilla tiene un botón con URL variable; por ahora no se admite en campañas."
    return ""


def template_text(template, part: str) -> str:
    for comp in template.components or []:
        if (comp.get("type") or "").upper() == part.upper():
            return comp.get("text") or ""
    return ""


def resolve_param(spec: dict, customer) -> str:
    source = (spec or {}).get("source", "texto")
    if source == "nombre":
        value = customer.name
    elif source == "empresa":
        value = customer.company
    elif source == "segmento":
        from .models import Customer
        value = dict(Customer.SEGMENT_CHOICES).get(customer.segment, customer.segment)
    else:
        value = (spec or {}).get("value", "")
    value = (value or "").strip()
    return value or _FALLBACKS.get(source, "-")


def build_parameters(campaign, customer) -> dict:
    """{"header": ["…"], "body": ["…", "…"]} in variable order."""
    variables = template_variables(campaign.template)
    params = campaign.template_params or {}
    return {
        part: [resolve_param((params.get(part) or {}).get(str(n), {}), customer) for n in nums]
        for part, nums in variables.items()
    }


def render_preview(campaign, customer) -> str:
    values = build_parameters(campaign, customer)

    def fill(text, vals):
        return _VAR_RE.sub(lambda m: vals[int(m.group(1)) - 1] if int(m.group(1)) - 1 < len(vals) else m.group(0), text)

    header = fill(template_text(campaign.template, "HEADER"), values["header"])
    body   = fill(template_text(campaign.template, "BODY"), values["body"])
    footer = template_text(campaign.template, "FOOTER")
    return "\n\n".join(p for p in (f"*{header}*" if header else "", body, footer) if p)


def validate_campaign(campaign) -> str:
    """Return an error message if the campaign cannot be sent ('' if OK)."""
    t = campaign.template
    if not t:
        return "Selecciona una plantilla aprobada por Meta para esta campaña."
    if t.status != "approved":
        return f"La plantilla «{t.name}» no está aprobada por Meta (estado: {t.get_status_display()})."
    reason = template_unsupported_reason(t)
    if reason:
        return reason
    params = campaign.template_params or {}
    for part, nums in template_variables(t).items():
        for n in nums:
            spec = (params.get(part) or {}).get(str(n))
            if not spec or spec.get("source") not in PARAM_SOURCES:
                return f"Falta asignar la variable {{{{{n}}}}} del {'encabezado' if part == 'header' else 'mensaje'}."
            if spec["source"] == "texto" and not (spec.get("value") or "").strip():
                return f"La variable {{{{{n}}}}} usa texto fijo pero está vacía."
    return ""


# ─── Audience ────────────────────────────────────────────────────────────────

def compute_audience(org, segment: str, campaign=None) -> dict:
    """
    Split the target segment into who receives the campaign and why the rest
    is excluded. Customers already processed by `campaign` are reported apart
    (they are skipped on resume).
    """
    from apps.integrations.models import WhatsAppContactLink
    from .models import Customer, WhatsAppCampaignRecipient

    qs = Customer.objects.filter(organization=org)
    if segment and segment != "all":
        qs = qs.filter(segment=segment)

    cap_since = timezone.now() - timedelta(days=FREQUENCY_CAP_DAYS)
    recent = WhatsAppCampaignRecipient.objects.filter(
        customer__organization=org, status="sent", sent_at__gte=cap_since,
    )
    done = set()
    if campaign is not None:
        done = set(campaign.recipients.values_list("customer_id", flat=True))
        recent = recent.exclude(campaign=campaign)
    recently_contacted = set(recent.values_list("customer_id", flat=True))

    # Linked WhatsApp numbers beat the stored phone (they are known to be on WhatsApp)
    linked = dict(
        WhatsAppContactLink.objects.filter(organization=org, customer__isnull=False)
        .values_list("customer_id", "wa_id")
    )

    out = {
        "total": 0, "eligible": [], "no_consent": 0, "opted_out": 0,
        "no_phone": 0, "recently_contacted": 0, "already_processed": 0,
    }
    for c in qs.only("id", "name", "phone", "company", "segment", "whatsapp_opt_in", "whatsapp_opt_out_at"):
        out["total"] += 1
        if c.id in done:
            out["already_processed"] += 1
            continue
        if c.whatsapp_opt_out_at and not c.whatsapp_opt_in:
            out["opted_out"] += 1
            continue
        if not c.whatsapp_opt_in:
            out["no_consent"] += 1
            continue
        phone = linked.get(c.id) or normalize_phone(org, c.phone)
        if not phone:
            out["no_phone"] += 1
            continue
        if c.id in recently_contacted:
            out["recently_contacted"] += 1
            continue
        out["eligible"].append((c, phone))
    return out


def audience_summary(audience: dict) -> dict:
    return {k: (len(v) if k == "eligible" else v) for k, v in audience.items()}


# ─── Meta send ───────────────────────────────────────────────────────────────

def send_template_message(integration, to: str, template, values: dict):
    """Send one template message. Returns (wa_message_id, error_message)."""
    from apps.integrations.views import META_GRAPH_BASE

    phone_number_id = integration.config.get("phone_number_id", "").strip()
    access_token    = integration.config.get("access_token", "").strip()
    if not phone_number_id or not access_token:
        return "", "Integración sin phone_number_id o access_token."

    components = []
    if values.get("header"):
        components.append({"type": "header", "parameters": [{"type": "text", "text": v} for v in values["header"]]})
    if values.get("body"):
        components.append({"type": "body", "parameters": [{"type": "text", "text": v} for v in values["body"]]})

    template_payload = {"name": template.name, "language": {"code": template.language}}
    if components:
        template_payload["components"] = components

    payload = json.dumps({
        "messaging_product": "whatsapp",
        "to": to,
        "type": "template",
        "template": template_payload,
    }).encode("utf-8")

    req = urllib.request.Request(
        f"{META_GRAPH_BASE}/{phone_number_id}/messages",
        data=payload,
        headers={
            "Authorization": f"Bearer {access_token}",
            "Content-Type": "application/json",
            "User-Agent": "OptimizaCRM/1.0",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            data = json.loads(resp.read().decode())
        msgs = data.get("messages") or [{}]
        return msgs[0].get("id", ""), ""
    except urllib.error.HTTPError as e:
        try:
            err = json.loads(e.read().decode()).get("error", {})
            detail = (err.get("error_data") or {}).get("details") or err.get("message") or str(e)
            code = err.get("code")
            return "", f"[{code}] {detail}" if code else detail
        except Exception:
            return "", str(e)
    except Exception as exc:
        return "", str(exc)


# ─── Runner ──────────────────────────────────────────────────────────────────

def run_campaign(campaign_id) -> None:
    """Send a campaign to its eligible audience. Safe to call again to resume."""
    from apps.integrations.models import Integration
    from .models import WhatsAppCampaign, WhatsAppCampaignRecipient

    try:
        campaign = WhatsAppCampaign.objects.select_related("template").get(id=campaign_id)
        org = campaign.organization
        integration = Integration.objects.filter(
            organization=org, channel_type="whatsapp", status="connected",
        ).first()
        if not integration:
            WhatsAppCampaign.objects.filter(id=campaign.id).update(
                status="failed", last_error="No hay integración de WhatsApp conectada.",
            )
            return

        audience = compute_audience(org, campaign.target_segment, campaign=campaign)
        for customer, phone in audience["eligible"]:
            # Stop if paused (quality guard / webhook) or deleted meanwhile
            if not WhatsAppCampaign.objects.filter(id=campaign.id, status="sending").exists():
                return
            values = build_parameters(campaign, customer)
            wa_id, error = send_template_message(integration, phone, campaign.template, values)
            WhatsAppCampaignRecipient.objects.get_or_create(
                campaign=campaign, customer=customer,
                defaults={
                    "phone": phone,
                    "status": "failed" if error else "sent",
                    "wa_message_id": wa_id,
                    "error": error[:1000],
                },
            )
            _refresh_counts(campaign)  # also bumps updated_at → progress heartbeat
            if pause_if_unhealthy(campaign.id, last_error=error):
                return
            time.sleep(SEND_INTERVAL_SECONDS)

        _refresh_counts(campaign)
        campaign.refresh_from_db()
        final = "sent" if campaign.sent_count > 0 or campaign.failed_count == 0 else "failed"
        WhatsAppCampaign.objects.filter(id=campaign.id, status="sending").update(
            status=final, sent_at=timezone.now(),
            last_error="" if final == "sent" else "Ningún mensaje pudo enviarse. Revisa los errores por destinatario.",
        )
    except Exception as exc:  # never leave a campaign silently stuck
        logger.exception("WhatsApp campaign %s crashed", campaign_id)
        WhatsAppCampaign.objects.filter(id=campaign_id, status="sending").update(
            last_error=f"Envío interrumpido: {exc}. Puedes reanudarlo.",
        )
    finally:
        close_old_connections()


def _refresh_counts(campaign) -> None:
    from .models import WhatsAppCampaign
    rec = campaign.recipients
    WhatsAppCampaign.objects.filter(id=campaign.id).update(
        sent_count=rec.filter(status="sent").count(),
        failed_count=rec.filter(status="failed").count(),
        updated_at=timezone.now(),
    )


def _error_code(error: str) -> str:
    m = re.match(r"\[(\d+)\]", error or "")
    return m.group(1) if m else ""


def pause_if_unhealthy(campaign_id, last_error: str = "") -> bool:
    """
    Pause a sending campaign when failures suggest Meta is about to (or did)
    penalise the number. Returns True if the campaign is now paused.
    Called by the sender after every message and by the delivery-status webhook.
    """
    from .models import WhatsAppCampaign, WhatsAppCampaignRecipient

    reason = ""
    code = _error_code(last_error)
    if code in FATAL_ERROR_CODES:
        reason = f"Meta devolvió un error que afectaría a todos los envíos: {last_error}"
    else:
        rec = WhatsAppCampaignRecipient.objects.filter(campaign_id=campaign_id)
        processed = rec.count()
        failed = rec.filter(status="failed").count()
        ecosystem = rec.filter(status="failed", error__startswith="[131049]").count()
        if ecosystem >= PAUSE_ECOSYSTEM_LIMIT:
            reason = (f"Meta no entregó {ecosystem} mensajes «para mantener un ecosistema saludable» (131049): "
                      "los destinatarios no están interactuando. Revisa la plantilla y el segmento antes de seguir.")
        elif processed >= PAUSE_MIN_PROCESSED and failed / processed > PAUSE_FAILURE_RATE:
            reason = (f"Fallaron {failed} de {processed} envíos ({failed * 100 // processed} %). "
                      "Se pausó para proteger la calidad del número.")
    if not reason:
        return False
    paused = WhatsAppCampaign.objects.filter(id=campaign_id, status="sending").update(
        status="paused", last_error=reason, updated_at=timezone.now(),
    )
    if paused:
        logger.warning("WhatsApp campaign %s auto-paused: %s", campaign_id, reason)
    return True


def send_test_message(campaign, phone: str):
    """Send the campaign template to one number (not counted, no consent check). Returns (wa_id, error)."""
    from apps.integrations.models import Integration
    from .models import Customer

    org = campaign.organization
    integration = Integration.objects.filter(organization=org, channel_type="whatsapp", status="connected").first()
    if not integration:
        return "", "No hay integración de WhatsApp conectada."
    to = normalize_phone(org, phone)
    if not to:
        return "", "Número de teléfono no válido."
    qs = Customer.objects.filter(organization=org)
    if campaign.target_segment != "all":
        qs = qs.filter(segment=campaign.target_segment)
    sample = qs.first() or Customer(name="", company="", segment="basic")
    return send_template_message(integration, to, campaign.template, build_parameters(campaign, sample))


def number_health(org) -> dict:
    """Quality rating and messaging tier of the business number, straight from Meta."""
    from apps.integrations.models import Integration
    from apps.integrations.views import META_GRAPH_BASE

    integration = Integration.objects.filter(organization=org, channel_type="whatsapp", status="connected").first()
    if not integration:
        return {"available": False, "error": "WhatsApp no está conectado."}
    pnid  = integration.config.get("phone_number_id", "").strip()
    token = integration.config.get("access_token", "").strip()
    if not pnid or not token:
        return {"available": False, "error": "Integración sin phone_number_id o access_token."}
    url = (f"{META_GRAPH_BASE}/{pnid}?fields=display_phone_number,verified_name,quality_rating,"
           "messaging_limit_tier,status,name_status")
    try:
        req = urllib.request.Request(url, headers={"Authorization": f"Bearer {token}", "User-Agent": "OptimizaCRM/1.0"})
        with urllib.request.urlopen(req, timeout=10) as resp:
            data = json.loads(resp.read().decode())
    except urllib.error.HTTPError as e:
        try:
            msg = json.loads(e.read().decode()).get("error", {}).get("message", str(e))
        except Exception:
            msg = str(e)
        return {"available": False, "error": msg}
    except Exception as exc:
        return {"available": False, "error": str(exc)}
    tiers = {"TIER_50": 50, "TIER_250": 250, "TIER_1K": 1000, "TIER_10K": 10000, "TIER_100K": 100000}
    tier = data.get("messaging_limit_tier") or ""
    return {
        "available":       True,
        "display_phone":   data.get("display_phone_number", ""),
        "verified_name":   data.get("verified_name", ""),
        "quality_rating":  (data.get("quality_rating") or "UNKNOWN").upper(),  # GREEN | YELLOW | RED | UNKNOWN
        "messaging_tier":  tier,
        "daily_limit":     tiers.get(tier),  # None = unlimited / unknown
        "status":          data.get("status", ""),
    }


def dispatch_campaign(campaign_id) -> None:
    """Run the campaign in a background thread (no Celery dependency)."""
    threading.Thread(target=run_campaign, args=(campaign_id,), daemon=True, name=f"wa-campaign-{campaign_id}").start()


def is_stale(campaign) -> bool:
    return campaign.status == "sending" and campaign.updated_at < timezone.now() - timedelta(minutes=STALE_SENDING_MINUTES)


# ─── Opt-out ─────────────────────────────────────────────────────────────────

_OPT_OUT_RE = re.compile(
    r"^\s*("
    r"baja|stop|alto|unsubscribe|cancelar|"
    r"dar(me)? de baja|darse de baja|"
    r"detener promociones|stop promotions|"
    r"no (me )?(env[ií]en|escriban|manden|mand[eé]s|escribas|contacten) m[aá]s.*|"
    r"no quiero (recibir )?m[aá]s (mensajes|promociones).*"
    r")\s*[.!]*\s*$",
    re.IGNORECASE,
)


def is_opt_out_message(text: str) -> bool:
    text = (text or "").strip()
    return bool(text) and len(text) <= 80 and bool(_OPT_OUT_RE.match(text))


def apply_whatsapp_opt_out(org, wa_id: str) -> int:
    """Opt out every Lead/Customer that belongs to this WhatsApp number. Returns how many changed."""
    from apps.integrations.models import WhatsAppContactLink
    from .models import Customer, Lead

    wa = _digits(wa_id)
    if len(wa) < LOCAL_NUMBER_LENGTH:
        return 0
    tail = wa[-LOCAL_NUMBER_LENGTH:]
    link = WhatsAppContactLink.objects.filter(organization=org, wa_id=wa).first()
    now = timezone.now()
    changed = 0
    for model, linked_id in ((Customer, link.customer_id if link else None),
                             (Lead, link.lead_id if link else None)):
        ids = {
            obj_id for obj_id, phone in
            model.objects.filter(organization=org).exclude(phone="").values_list("id", "phone")
            if _digits(phone).endswith(tail)
        }
        if linked_id:
            ids.add(linked_id)
        if ids:
            changed += model.objects.filter(id__in=ids).update(whatsapp_opt_in=False, whatsapp_opt_out_at=now)
    return changed


# ─── Opt-in from public channels ─────────────────────────────────────────────

def is_truthy(value) -> bool:
    return value is True or str(value).strip().lower() in ("true", "1", "on", "yes", "si", "sí")


def record_opt_in(record, source: str, consent_text: str = "", ip: str = "") -> None:
    """
    Register a WhatsApp opt-in captured from a public form/widget, keeping the
    proof (exact text accepted, IP, timestamp) in custom_fields. Never revokes.
    Requires a phone number — consent without a number is meaningless.
    """
    if not (record.phone or "").strip() or record.whatsapp_opt_in:
        return
    record.set_whatsapp_opt_in(True, source)
    proof = dict(record.custom_fields or {})
    proof["whatsapp_consent"] = {
        "text":   consent_text[:500],
        "ip":     ip,
        "at":     timezone.now().isoformat(),
        "source": source,
    }
    record.custom_fields = proof
    record.save(update_fields=record.WHATSAPP_CONSENT_FIELDS + ["custom_fields", "updated_at"])
