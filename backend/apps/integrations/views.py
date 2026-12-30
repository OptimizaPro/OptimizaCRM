"""
Optimiza-CRM – Integrations views
Copyright (c) 2024-2025 Nelson Alvarez / OptimizaPro
"""

import datetime
import imaplib
import json
import logging

logger = logging.getLogger(__name__)
import smtplib
import email as email_lib
import urllib.request
import urllib.error
from email.header import decode_header as decode_email_header
from email.utils import parseaddr, parsedate_to_datetime
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText

from django.utils import timezone
from rest_framework import viewsets, status
from rest_framework.decorators import action
from rest_framework.response import Response

from core.permissions import IsOrgAdmin, IsReadOnlyOrAbove
from core.middleware import get_current_organization
from .models import Integration, IntegrationLog, Message, WhatsAppContactLink, WhatsAppTemplate
from .serializers import IntegrationSerializer, IntegrationLogSerializer, MessageSerializer, WhatsAppTemplateSerializer


# ─── IMAP / SMTP helpers ──────────────────────────────────────────────────────

def _decode_mime_words(s):
    if not s:
        return ""
    parts = decode_email_header(s)
    result = []
    for part, enc in parts:
        if isinstance(part, bytes):
            result.append(part.decode(enc or "utf-8", errors="replace"))
        else:
            result.append(part)
    return "".join(result)


def _extract_body(msg):
    body_text = body_html = ""
    if msg.is_multipart():
        for part in msg.walk():
            ct = part.get_content_type()
            cd = str(part.get("Content-Disposition", ""))
            if "attachment" in cd:
                continue
            if ct == "text/plain" and not body_text:
                payload = part.get_payload(decode=True)
                if payload:
                    body_text = payload.decode(part.get_content_charset() or "utf-8", errors="replace")
            elif ct == "text/html" and not body_html:
                payload = part.get_payload(decode=True)
                if payload:
                    body_html = payload.decode(part.get_content_charset() or "utf-8", errors="replace")
    else:
        payload = msg.get_payload(decode=True)
        if payload:
            ct = msg.get_content_type()
            charset = msg.get_content_charset() or "utf-8"
            text = payload.decode(charset, errors="replace")
            if ct == "text/html":
                body_html = text
            else:
                body_text = text
    return body_text, body_html


def _fetch_imap_emails(integration, limit=50):
    """Fetch emails via IMAP and save as Message objects. Returns (created, error)."""
    config    = integration.config
    imap_host = config.get("imap_host", "imap.gmail.com")
    imap_port = int(config.get("imap_port", 993))
    username  = config.get("username", "")
    password  = config.get("password", "")

    try:
        mail = imaplib.IMAP4_SSL(imap_host, imap_port)
        mail.login(username, password)
        mail.select("INBOX")

        _, data  = mail.search(None, "ALL")
        all_ids  = data[0].split()
        recent   = all_ids[-limit:] if len(all_ids) > limit else all_ids

        created = 0
        for num in reversed(recent):
            _, msg_data = mail.fetch(num, "(RFC822)")
            if not msg_data or not msg_data[0]:
                continue
            raw = msg_data[0][1]
            msg = email_lib.message_from_bytes(raw)

            message_id = msg.get("Message-ID", f"imap-{num.decode()}").strip()
            subject    = _decode_mime_words(msg.get("Subject", ""))
            from_addr  = _decode_mime_words(msg.get("From", ""))
            to_addr    = _decode_mime_words(msg.get("To", ""))
            date_str   = msg.get("Date", "")
            thread_id  = (msg.get("References", "") or msg.get("In-Reply-To", "") or "").strip()

            try:
                received_at = parsedate_to_datetime(date_str)
                if received_at.tzinfo is None:
                    received_at = timezone.make_aware(received_at)
            except Exception:
                received_at = timezone.now()

            body_text, body_html = _extract_body(msg)

            _, was_created = Message.objects.get_or_create(
                integration=integration,
                external_id=message_id,
                defaults={
                    "organization":  integration.organization,
                    "direction":     "inbound",
                    "from_address":  from_addr,
                    "to_address":    to_addr,
                    "subject":       subject,
                    "body_text":     body_text,
                    "body_html":     body_html,
                    "thread_id":     thread_id,
                    "received_at":   received_at,
                },
            )
            if was_created:
                created += 1

        mail.close()
        mail.logout()
        return created, None

    except imaplib.IMAP4.error as e:
        return 0, str(e)
    except Exception as e:
        return 0, str(e)


def _send_smtp_email(integration, to_address, subject, body_text, in_reply_to=None, references=None):
    """Send email via SMTP. Returns error string or None on success."""
    config    = integration.config
    host      = config.get("host", "smtp.gmail.com")
    port      = int(config.get("port", 587))
    username  = config.get("username", "")
    password  = config.get("password", "")
    from_name = config.get("from_name", "")

    msg = MIMEMultipart("alternative")
    msg["Subject"] = subject
    msg["From"]    = f"{from_name} <{username}>" if from_name else username
    msg["To"]      = to_address
    if in_reply_to:
        msg["In-Reply-To"] = in_reply_to
    if references:
        msg["References"] = references
    msg.attach(MIMEText(body_text, "plain", "utf-8"))

    try:
        with smtplib.SMTP(host, port, timeout=15) as server:
            server.ehlo()
            server.starttls()
            server.login(username, password)
            server.sendmail(username, [to_address], msg.as_string())
        return None
    except Exception as e:
        return str(e)


# ─── Brevo helpers ────────────────────────────────────────────────────────────

BREVO_API_BASE = "https://api.brevo.com/v3"


def _brevo_request(api_key, method, path, payload=None):
    """Make a request to Brevo REST API. Returns (response_dict, error_str)."""
    url = f"{BREVO_API_BASE}{path}"
    data = json.dumps(payload).encode("utf-8") if payload else None
    req = urllib.request.Request(
        url,
        data=data,
        method=method,
        headers={
            "api-key":      api_key,
            "Content-Type": "application/json",
            "Accept":       "application/json",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            body = resp.read()
            return json.loads(body) if body else {}, None
    except urllib.error.HTTPError as e:
        try:
            err_body = json.loads(e.read())
            msg = err_body.get("message", str(e))
        except Exception:
            msg = str(e)
        return {}, msg
    except Exception as e:
        return {}, str(e)


def _validate_brevo_key(api_key):
    """Validate API key by fetching account info. Returns (account_dict, error_str)."""
    return _brevo_request(api_key, "GET", "/account")


def send_brevo_email(api_key, sender_name, sender_email, to_address, subject, body_text, body_html=None):
    """Send a transactional email via Brevo API. Returns error string or None on success."""
    payload = {
        "sender": {"name": sender_name or "OptimizaCRM", "email": sender_email},
        "to":     [{"email": to_address}],
        "subject": subject,
        "textContent": body_text,
    }
    if body_html:
        payload["htmlContent"] = body_html

    _, error = _brevo_request(api_key, "POST", "/smtp/email", payload)
    return error


# ─── WhatsApp helpers ────────────────────────────────────────────────────────

META_GRAPH_BASE = "https://graph.facebook.com/v19.0"


def _send_whatsapp_message(integration, to_phone: str, body: str):
    """
    Send a WhatsApp text message via Meta Business Cloud API.
    Returns error string or None on success.
    """
    config          = integration.config
    phone_number_id = config.get("phone_number_id", "").strip()
    access_token    = config.get("access_token", "").strip()

    if not phone_number_id or not access_token:
        return "Integración sin phone_number_id o access_token."

    # Normalize: strip leading + and spaces/dashes
    to_phone = to_phone.lstrip("+").replace(" ", "").replace("-", "")

    payload = json.dumps({
        "messaging_product": "whatsapp",
        "to":   to_phone,
        "type": "text",
        "text": {"body": body},
    }).encode("utf-8")

    req = urllib.request.Request(
        f"{META_GRAPH_BASE}/{phone_number_id}/messages",
        data=payload,
        headers={
            "Authorization": f"Bearer {access_token}",
            "Content-Type":  "application/json",
            "User-Agent":    "OptimizaCRM/1.0",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            json.loads(resp.read().decode())
        return None
    except urllib.error.HTTPError as e:
        try:
            err_body = json.loads(e.read().decode())
            msg = err_body.get("error", {}).get("message", str(e))
        except Exception:
            msg = str(e)
        return msg
    except Exception as exc:
        return str(exc)


# ─── WhatsApp inbound parsing & media ────────────────────────────────────────

_WA_MEDIA_TYPES = ("image", "audio", "video", "document", "sticker")


def _parse_whatsapp_message(msg: dict):
    """
    Turn a Meta webhook message into (body_text, extra_metadata).

    body_text is a human-readable preview (used in lists, search and AI);
    extra_metadata keeps the structured data the chat UI needs to render
    media, contacts, locations, reactions, etc.
    """
    msg_type = msg.get("type", "")
    extra: dict = {}

    context = msg.get("context") or {}
    if context.get("id"):
        extra["reply_to"] = context["id"]

    if msg_type == "text":
        return msg.get("text", {}).get("body", ""), extra

    if msg_type in _WA_MEDIA_TYPES:
        data    = msg.get(msg_type, {}) or {}
        caption = (data.get("caption") or "").strip()
        media   = {
            "id":        data.get("id", ""),
            "mime_type": data.get("mime_type", ""),
        }
        if data.get("filename"):
            media["filename"] = data["filename"]
        if msg_type == "audio" and data.get("voice"):
            media["voice"] = True
        if msg_type == "sticker" and data.get("animated"):
            media["animated"] = True
        if caption:
            media["caption"] = caption
        extra["media"] = media

        labels = {
            "image":    "📷 Foto",
            "audio":    "🎤 Nota de voz" if media.get("voice") else "🎵 Audio",
            "video":    "🎬 Video",
            "document": f"📄 {media.get('filename') or 'Documento'}",
            "sticker":  "Sticker",
        }
        label = labels[msg_type]
        return (f"{label}: {caption}" if caption else label), extra

    if msg_type == "contacts":
        contacts = []
        for c in msg.get("contacts", []) or []:
            name = c.get("name", {}) or {}
            contacts.append({
                "name":   name.get("formatted_name") or " ".join(
                    filter(None, [name.get("first_name"), name.get("last_name")])
                ) or "Contacto",
                "phones": [
                    {"phone": ph.get("phone", ""), "wa_id": ph.get("wa_id", ""), "type": ph.get("type", "")}
                    for ph in (c.get("phones") or []) if ph.get("phone") or ph.get("wa_id")
                ],
                "emails": [e.get("email", "") for e in (c.get("emails") or []) if e.get("email")],
                "org":    (c.get("org") or {}).get("company", ""),
            })
        extra["contacts"] = contacts
        names = ", ".join(c["name"] for c in contacts) or "Contacto"
        return f"👤 {names}", extra

    if msg_type == "location":
        loc = msg.get("location", {}) or {}
        extra["location"] = {
            "latitude":  loc.get("latitude"),
            "longitude": loc.get("longitude"),
            "name":      loc.get("name", ""),
            "address":   loc.get("address", ""),
            "url":       loc.get("url", ""),
        }
        label = loc.get("name") or loc.get("address") or f"{loc.get('latitude', '')}, {loc.get('longitude', '')}"
        return f"📍 {label}", extra

    if msg_type == "reaction":
        reaction = msg.get("reaction", {}) or {}
        emoji    = reaction.get("emoji", "")
        extra["reaction"] = {"emoji": emoji, "message_id": reaction.get("message_id", "")}
        return (f"Reaccionó {emoji}" if emoji else "Quitó una reacción"), extra

    if msg_type == "interactive":
        inter = msg.get("interactive", {}) or {}
        reply = inter.get("button_reply") or inter.get("list_reply") or {}
        title = reply.get("title", "")
        if reply.get("description"):
            title = f"{title} — {reply['description']}"
        return title or "[Respuesta interactiva]", extra

    if msg_type == "button":
        return (msg.get("button", {}) or {}).get("text", "") or "[Botón]", extra

    if msg_type == "order":
        items = (msg.get("order", {}) or {}).get("product_items", []) or []
        return f"🛒 Pedido ({len(items)} productos)", extra

    if msg_type == "unsupported":
        return "Mensaje no compatible (WhatsApp no permite mostrarlo aquí)", extra

    return f"[Mensaje tipo {msg_type}]", extra


def _fetch_whatsapp_media(integration, media_id: str):
    """
    Download a media object from Meta. Returns (bytes, mime_type, error).
    Meta keeps media for ~30 days; the download URL itself expires in minutes,
    so it is resolved on every call.
    """
    access_token = integration.config.get("access_token", "").strip()
    if not access_token:
        return None, None, "Integración sin access_token."
    headers = {"Authorization": f"Bearer {access_token}", "User-Agent": "OptimizaCRM/1.0"}
    try:
        req = urllib.request.Request(f"{META_GRAPH_BASE}/{media_id}", headers=headers)
        with urllib.request.urlopen(req, timeout=10) as resp:
            info = json.loads(resp.read().decode())
        url = info.get("url")
        if not url:
            return None, None, "Meta no devolvió la URL del archivo."
        req = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(req, timeout=30) as resp:
            content = resp.read()
            mime    = info.get("mime_type") or resp.headers.get("Content-Type", "application/octet-stream")
        return content, mime, None
    except urllib.error.HTTPError as e:
        try:
            msg = json.loads(e.read().decode()).get("error", {}).get("message", str(e))
        except Exception:
            msg = str(e)
        return None, None, msg
    except Exception as exc:
        return None, None, str(exc)


# ─── WhatsApp ↔ CRM contact resolution ───────────────────────────────────────

_PHONE_TAIL = 8  # local number length in Guatemala; used to match numbers saved without country code


def _digits(value: str) -> str:
    return "".join(ch for ch in (value or "") if ch.isdigit())


def _crm_ref(kind: str, obj_id, name: str, phone: str) -> dict:
    return {"kind": kind, "id": str(obj_id), "name": (name or "").strip(), "phone": phone or ""}


def resolve_whatsapp_contacts(org, wa_ids):
    """
    Map each WhatsApp number to the CRM record it belongs to.

    Priority: explicit WhatsAppContactLink > exact phone match > match on the
    last 8 digits (numbers saved without country code or with formatting).
    Customers win over Leads (further along the funnel). Returns
    {wa_id: {"kind": "lead"|"customer", "id", "name", "phone"}} for matches only.
    """
    from apps.crm.models import Customer, Lead

    wa_ids = {w for w in (_digits(w) for w in wa_ids) if w}
    if not wa_ids:
        return {}

    result = {}

    # 1) Explicit links
    links = (
        WhatsAppContactLink.objects.filter(organization=org, wa_id__in=wa_ids)
        .select_related("lead", "customer")
    )
    for link in links:
        if link.customer:
            result[link.wa_id] = _crm_ref("customer", link.customer.id, link.customer.name, link.customer.phone)
        elif link.lead:
            result[link.wa_id] = _crm_ref("lead", link.lead.id, link.lead.full_name, link.lead.phone)

    pending = wa_ids - result.keys()
    if not pending:
        return result

    # 2) Phone matching — leads first, customers override them
    exact, tail = {}, {}
    leads = (
        Lead.objects.filter(organization=org).exclude(phone="")
        .order_by("updated_at").values("id", "first_name", "last_name", "phone")
    )
    customers = (
        Customer.objects.filter(organization=org).exclude(phone="")
        .order_by("updated_at").values("id", "name", "phone")
    )
    records = [
        _crm_ref("lead", l["id"], f"{l['first_name']} {l['last_name']}", l["phone"]) for l in leads
    ] + [
        _crm_ref("customer", c["id"], c["name"], c["phone"]) for c in customers
    ]
    # Later entries overwrite earlier ones: most recently updated wins, customers over leads
    for ref in records:
        d = _digits(ref["phone"])
        if len(d) < _PHONE_TAIL:
            continue
        exact[d] = ref
        tail[d[-_PHONE_TAIL:]] = ref

    for wa in pending:
        ref = exact.get(wa) or (tail.get(wa[-_PHONE_TAIL:]) if len(wa) >= _PHONE_TAIL else None)
        if ref:
            result[wa] = ref
    return result


def _handle_message_statuses(statuses):
    """Mark campaign recipients as failed when Meta reports an async delivery failure."""
    failed = [st for st in statuses or [] if st.get("status") == "failed" and st.get("id")]
    if not failed:
        return
    from apps.crm.models import WhatsAppCampaign, WhatsAppCampaignRecipient
    touched = set()
    for st in failed:
        err = (st.get("errors") or [{}])[0]
        detail = (err.get("error_data") or {}).get("details") or err.get("message") or err.get("title") or "Fallo de entrega"
        code = err.get("code")
        rows = WhatsAppCampaignRecipient.objects.filter(wa_message_id=st["id"])
        for r in rows:
            touched.add(r.campaign_id)
        rows.update(status="failed", error=(f"[{code}] {detail}" if code else detail)[:1000])
    from apps.crm.whatsapp_campaigns import pause_if_unhealthy
    for campaign_id in touched:
        rec = WhatsAppCampaignRecipient.objects.filter(campaign_id=campaign_id)
        WhatsAppCampaign.objects.filter(id=campaign_id).update(
            sent_count=rec.filter(status="sent").count(),
            failed_count=rec.filter(status="failed").count(),
        )
        # Async failures (e.g. 131049) can also trip the quality guard mid-send
        pause_if_unhealthy(campaign_id)


def _handle_template_status_update(waba_id: str, value: dict):
    """Meta webhook field `message_template_status_update` → keep template status in sync."""
    status_map = {
        "APPROVED": "approved", "REJECTED": "rejected", "PENDING": "pending",
        "PAUSED": "paused", "DISABLED": "rejected", "FLAGGED": "paused",
        "REINSTATED": "approved", "PENDING_DELETION": "paused",
    }
    new_status = status_map.get((value.get("event") or "").upper())
    if not new_status:
        return
    qs = WhatsAppTemplate.objects.all()
    template_id = str(value.get("message_template_id") or "")
    if template_id:
        qs = qs.filter(meta_template_id=template_id)
    else:
        qs = qs.filter(name=value.get("message_template_name", ""),
                       language=value.get("message_template_language", ""))
    if waba_id:
        org_ids = Integration.objects.filter(
            channel_type="whatsapp", config__waba_id=waba_id,
        ).values_list("organization_id", flat=True)
        qs = qs.filter(organization_id__in=list(org_ids))
    reason = value.get("reason") or ""
    qs.update(
        status=new_status,
        rejection_reason=("" if reason in ("NONE", "") else reason) if new_status == "rejected" else "",
    )


def _components_with_examples(components):
    """
    Meta rejects templates whose HEADER/BODY use {{n}} variables without
    example values. Add neutral examples when the template has none.
    """
    import copy
    import re as _re
    out = copy.deepcopy(components or [])
    samples = ["Carlos", "Empresa Ejemplo", "VIP", "15 de enero", "Q100", "Guatemala"]
    for comp in out:
        ctype = (comp.get("type") or "").upper()
        text = comp.get("text") or ""
        nums = sorted({int(n) for n in _re.findall(r"\{\{\s*(\d+)\s*\}\}", text)})
        if not nums or comp.get("example"):
            continue
        values = [samples[(n - 1) % len(samples)] for n in nums]
        if ctype == "BODY":
            comp["example"] = {"body_text": [values]}
        elif ctype == "HEADER":
            comp["example"] = {"header_text": values[:1]}
    return out


# ─── ViewSets ─────────────────────────────────────────────────────────────────

class IntegrationViewSet(viewsets.ModelViewSet):
    serializer_class   = IntegrationSerializer
    permission_classes = [IsReadOnlyOrAbove]

    def get_queryset(self):
        org = get_current_organization()
        if not org:
            return Integration.objects.none()
        return Integration.objects.filter(organization=org)

    def get_permissions(self):
        if self.action in ["create", "update", "partial_update", "destroy", "connect", "disconnect"]:
            return [IsOrgAdmin()]
        return super().get_permissions()

    def perform_create(self, serializer):
        serializer.save(organization=get_current_organization())

    @action(detail=True, methods=["post"])
    def connect(self, request, pk=None):
        integration = self.get_object()
        config      = request.data.get("config", {})

        # WhatsApp: solo verify_token es obligatorio para guardar.
        # phone_number_id y access_token son necesarios para enviar/recibir,
        # pero se puede guardar primero solo con verify_token para validar el webhook en Meta.
        if integration.channel_type == "whatsapp":
            if not config.get("verify_token"):
                return Response(
                    {"error": "Campos requeridos: verify_token"},
                    status=status.HTTP_400_BAD_REQUEST,
                )
            # Validate access_token against Meta only if one is provided
            token = config.get("access_token", "").strip()
            if token:
                try:
                    req = urllib.request.Request(
                        f"https://graph.facebook.com/v19.0/me?access_token={token}",
                        headers={"User-Agent": "OptimizaCRM/1.0"},
                    )
                    with urllib.request.urlopen(req, timeout=8) as resp:
                        data = json.loads(resp.read().decode())
                        if "error" in data:
                            return Response(
                                {"error": f"Token inválido: {data['error'].get('message', 'error desconocido')}"},
                                status=status.HTTP_400_BAD_REQUEST,
                            )
                except urllib.error.HTTPError as e:
                    body = json.loads(e.read().decode())
                    msg = body.get("error", {}).get("message", str(e))
                    return Response(
                        {"error": f"Token inválido: {msg}"},
                        status=status.HTTP_400_BAD_REQUEST,
                    )
                except Exception as exc:
                    logger.warning("WhatsApp token validation failed: %s", exc)
                    return Response(
                        {"error": "No se pudo verificar el token con Meta. Comprueba tu conexión e inténtalo de nuevo."},
                        status=status.HTTP_400_BAD_REQUEST,
                    )
        else:
            required = {
                "email":     ["username", "password"],
                "brevo":     ["api_key", "sender_email"],
                "facebook":  ["page_id", "access_token"],
                "instagram": ["account_id", "access_token"],
                "telegram":  ["bot_token"],
                "sms":       ["account_sid", "auth_token", "from_number"],
            }
            missing = [f for f in required.get(integration.channel_type, []) if not config.get(f)]
            if missing:
                return Response(
                    {"error": f"Campos requeridos: {', '.join(missing)}"},
                    status=status.HTTP_400_BAD_REQUEST,
                )

        # Validate Brevo API key before saving
        if integration.channel_type == "brevo":
            _, err = _validate_brevo_key(config["api_key"])
            if err:
                return Response(
                    {"error": f"API Key de Brevo inválida: {err}"},
                    status=status.HTTP_400_BAD_REQUEST,
                )

        if integration.channel_type == "email":
            config.setdefault("imap_host", "imap.gmail.com")
            config.setdefault("imap_port", "993")
            config.setdefault("host",      "smtp.gmail.com")
            config.setdefault("port",      "587")

        integration.config        = config
        integration.status        = "connected"
        integration.connected_at  = timezone.now()
        integration.error_message = ""
        integration.save()

        IntegrationLog.objects.create(
            integration=integration, direction="outbound",
            message_type="system", content="Integración conectada correctamente", status="success",
        )
        return Response(IntegrationSerializer(integration).data)

    @action(detail=True, methods=["post"])
    def disconnect(self, request, pk=None):
        integration = self.get_object()
        integration.status        = "disconnected"
        integration.connected_at  = None
        integration.config        = {}
        integration.error_message = ""
        integration.save()

        IntegrationLog.objects.create(
            integration=integration, direction="outbound",
            message_type="system", content="Integración desconectada", status="success",
        )
        return Response(IntegrationSerializer(integration).data)

    @action(detail=True, methods=["post"], url_path="test")
    def test_connection(self, request, pk=None):
        integration = self.get_object()
        if integration.status != "connected":
            return Response({"error": "La integración no está conectada."}, status=400)

        if integration.channel_type == "email":
            _, error = _fetch_imap_emails(integration, limit=1)
            if error:
                integration.status        = "error"
                integration.error_message = error
                integration.save()
                return Response({"status": "error", "message": error}, status=400)

        elif integration.channel_type == "brevo":
            _, error = _validate_brevo_key(integration.config.get("api_key", ""))
            if error:
                integration.status        = "error"
                integration.error_message = error
                integration.save()
                return Response({"status": "error", "message": error}, status=400)

        integration.last_sync_at = timezone.now()
        integration.save()

        IntegrationLog.objects.create(
            integration=integration, direction="outbound",
            message_type="system", content="Prueba de conexión exitosa", status="success",
        )
        return Response({"status": "ok", "message": "Prueba de conexión exitosa"})

    @action(detail=True, methods=["get"])
    def logs(self, request, pk=None):
        integration = self.get_object()
        logs = integration.logs.all()[:50]
        return Response(IntegrationLogSerializer(logs, many=True).data)

    @action(detail=True, methods=["post"])
    def fetch(self, request, pk=None):
        integration = self.get_object()
        if integration.status != "connected":
            return Response({"error": "La integración no está conectada."}, status=400)
        if integration.channel_type != "email":
            return Response({"error": "Fetch solo disponible para integraciones de email."}, status=400)

        limit   = int(request.data.get("limit", 50))
        created, error = _fetch_imap_emails(integration, limit=limit)

        if error:
            integration.status        = "error"
            integration.error_message = error
            integration.save()
            return Response({"error": error}, status=400)

        integration.last_sync_at  = timezone.now()
        integration.error_message = ""
        integration.save()

        IntegrationLog.objects.create(
            integration=integration, direction="inbound",
            message_type="system", content=f"Obtenidos {created} mensajes nuevos", status="success",
        )
        return Response({"status": "ok", "new_messages": created})


class MessageViewSet(viewsets.ModelViewSet):
    serializer_class   = MessageSerializer
    permission_classes = [IsReadOnlyOrAbove]
    http_method_names  = ["get", "patch", "post", "delete", "head", "options"]

    def get_queryset(self):
        org = get_current_organization()
        if not org:
            return Message.objects.none()
        qs        = Message.objects.filter(organization=org).select_related("integration")
        channel   = self.request.query_params.get("channel")
        is_read   = self.request.query_params.get("is_read")
        direction = self.request.query_params.get("direction")
        exclude_channel = self.request.query_params.get("exclude_channel")
        if channel:
            qs = qs.filter(integration__channel_type=channel)
        if exclude_channel:
            qs = qs.exclude(integration__channel_type=exclude_channel)
        if is_read is not None:
            qs = qs.filter(is_read=is_read.lower() == "true")
        if direction:
            qs = qs.filter(direction=direction)
        return qs

    @action(detail=True, methods=["patch"], url_path="read")
    def mark_read(self, request, pk=None):
        message = self.get_object()
        message.is_read = True
        message.save(update_fields=["is_read"])
        return Response(MessageSerializer(message).data)

    @action(detail=False, methods=["get"], url_path="whatsapp")
    def whatsapp(self, request):
        """Latest WhatsApp messages (unpaginated) so the inbox can build full chat threads."""
        org = get_current_organization()
        if not org:
            return Response([])
        try:
            limit = min(int(request.query_params.get("limit", 1000)), 2000)
        except ValueError:
            limit = 1000
        qs = (
            Message.objects.filter(organization=org, integration__channel_type="whatsapp")
            .select_related("integration")
            .order_by("-received_at")[:limit]
        )
        return Response(MessageSerializer(qs, many=True).data)

    @action(detail=True, methods=["get"], url_path="media")
    def media(self, request, pk=None):
        """
        Serve the media attached to a WhatsApp message (image, audio, video,
        document, sticker). First request downloads it from Meta and caches it
        in our storage, so it keeps working after Meta expires it (~30 days).
        Always streamed through this authenticated endpoint — never a public URL.
        """
        import mimetypes
        import uuid
        from django.core.files.base import ContentFile
        from django.core.files.storage import default_storage
        from django.http import HttpResponse
        from django.utils.http import content_disposition_header

        message = self.get_object()
        meta    = dict(message.metadata or {})
        media   = dict(meta.get("media") or {})
        if not media.get("id") and not media.get("stored_path"):
            return Response({"error": "Este mensaje no tiene archivo adjunto."}, status=404)

        content = None
        mime    = media.get("mime_type") or "application/octet-stream"

        stored = media.get("stored_path")
        if stored:
            try:
                with default_storage.open(stored, "rb") as fh:
                    content = fh.read()
            except Exception:
                logger.warning("WhatsApp media cache missing for message %s", message.id)

        if content is None:
            content, fetched_mime, error = _fetch_whatsapp_media(message.integration, media["id"])
            if error:
                return Response(
                    {"error": f"No se pudo obtener el archivo de WhatsApp: {error}"},
                    status=502,
                )
            mime = (fetched_mime or mime).split(";")[0].strip()
            ext  = mimetypes.guess_extension(mime) or ""
            try:
                path = default_storage.save(
                    f"whatsapp-media/{message.organization_id}/{uuid.uuid4().hex}{ext}",
                    ContentFile(content),
                )
                media["stored_path"] = path
                media["mime_type"]   = mime
                meta["media"]        = media
                message.metadata     = meta
                message.save(update_fields=["metadata"])
            except Exception:
                logger.exception("Could not cache WhatsApp media for message %s", message.id)

        resp = HttpResponse(content, content_type=mime)
        filename = media.get("filename") or f"whatsapp-{message.id}{mimetypes.guess_extension(mime) or ''}"
        resp["Content-Disposition"] = content_disposition_header(False, filename)
        resp["Cache-Control"]       = "private, max-age=86400"
        return resp

    @action(detail=False, methods=["post"], url_path="mark-all-read")
    def mark_all_read(self, request):
        org = get_current_organization()
        Message.objects.filter(organization=org, is_read=False).update(is_read=True)
        return Response({"status": "ok"})

    @action(detail=False, methods=["get"], url_path="whatsapp-contacts")
    def whatsapp_contacts(self, request):
        """CRM record (lead/customer) behind each WhatsApp number of the org."""
        org = get_current_organization()
        if not org:
            return Response({})
        wa_ids = (
            Message.objects.filter(organization=org, integration__channel_type="whatsapp")
            .order_by()  # drop default ordering, otherwise DISTINCT includes received_at
            .values_list("metadata__wa_id", flat=True)
            .distinct()
        )
        return Response(resolve_whatsapp_contacts(org, [w for w in wa_ids if w]))

    @action(detail=False, methods=["post"], url_path="whatsapp-contacts/link")
    def link_whatsapp_contact(self, request):
        """
        Link a WhatsApp number to an existing Lead or Customer.
        If the record has no phone yet, the WhatsApp number is saved on it.
        """
        from apps.crm.models import Customer, Lead
        from core.permissions import CanWriteCRM

        if not CanWriteCRM().has_permission(request, self):
            return Response({"error": "No tienes permiso para modificar el CRM."}, status=403)

        org   = get_current_organization()
        wa_id = _digits(request.data.get("wa_id", ""))
        kind  = request.data.get("kind")
        obj_id = request.data.get("id")
        if not wa_id or kind not in ("lead", "customer") or not obj_id:
            return Response({"error": "Se requieren wa_id, kind (lead|customer) e id."}, status=400)

        model  = Lead if kind == "lead" else Customer
        record = model.objects.filter(organization=org, id=obj_id).first()
        if not record:
            return Response({"error": "Registro no encontrado."}, status=404)

        WhatsAppContactLink.objects.update_or_create(
            organization=org, wa_id=wa_id,
            defaults={"lead": record if kind == "lead" else None,
                      "customer": record if kind == "customer" else None},
        )
        if not record.phone:
            record.phone = f"+{wa_id}"
            record.save(update_fields=["phone", "updated_at"])

        return Response(resolve_whatsapp_contacts(org, [wa_id]).get(wa_id, {}))

    @action(detail=False, methods=["get"], url_path="unread-counts")
    def unread_counts(self, request):
        """Unread inbound messages per channel, for the sidebar badges."""
        org = get_current_organization()
        if not org:
            return Response({"email": 0, "whatsapp": 0, "total": 0})
        unread = Message.objects.filter(organization=org, direction="inbound", is_read=False)
        whatsapp = unread.filter(integration__channel_type="whatsapp").count()
        email    = unread.exclude(integration__channel_type="whatsapp").count()
        return Response({"email": email, "whatsapp": whatsapp, "total": email + whatsapp})

    @action(detail=False, methods=["post"], url_path="bulk-read")
    def bulk_read(self, request):
        ids = request.data.get("ids", [])
        if not ids:
            return Response({"updated": 0})
        org = get_current_organization()
        updated = Message.objects.filter(organization=org, id__in=ids, is_read=False).update(is_read=True)
        return Response({"updated": updated})

    @action(detail=False, methods=["post"], url_path="bulk-delete")
    def bulk_delete(self, request):
        ids = request.data.get("ids", [])
        if not ids:
            return Response({"error": "No se proporcionaron IDs."}, status=400)
        org     = get_current_organization()
        deleted, _ = Message.objects.filter(organization=org, id__in=ids).delete()
        return Response({"deleted": deleted})

    @action(detail=True, methods=["post"])
    def reply(self, request, pk=None):
        message = self.get_object()
        body    = request.data.get("body", "").strip()
        if not body:
            return Response({"error": "El cuerpo de la respuesta es obligatorio."}, status=400)

        integration = message.integration
        if integration.status != "connected":
            return Response({"error": "La integración no está conectada."}, status=400)

        # ── WhatsApp reply ────────────────────────────────────────────────────
        if integration.channel_type == "whatsapp":
            to_phone = message.from_address
            error    = _send_whatsapp_message(integration, to_phone, body)
            if error:
                return Response({"error": error}, status=400)

            wa_id = message.metadata.get("wa_id", to_phone.lstrip("+"))
            sent  = Message.objects.create(
                organization=integration.organization,
                integration=integration,
                external_id=f"sent-wa-{timezone.now().timestamp()}",
                direction="outbound",
                from_address="",
                to_address=to_phone,
                subject=message.subject or "",
                body_text=body,
                thread_id=message.thread_id or message.external_id,
                received_at=timezone.now(),
                is_read=True,
                metadata={"wa_id": wa_id, "msg_type": "text"},
            )
            IntegrationLog.objects.create(
                integration=integration, direction="outbound",
                contact=to_phone, message_type="whatsapp",
                content=body[:200], status="success",
            )
            return Response(MessageSerializer(sent).data, status=201)

        # ── Email reply ───────────────────────────────────────────────────────
        if integration.channel_type in ("email", "brevo", "outlook"):
            _, from_email = parseaddr(message.from_address)
            to_address    = from_email or message.from_address
            subject       = message.subject or ""
            if not subject.lower().startswith("re:"):
                subject = f"Re: {subject}"

            error = _send_smtp_email(
                integration=integration,
                to_address=to_address,
                subject=subject,
                body_text=body,
                in_reply_to=message.external_id,
                references=" ".join(filter(None, [message.thread_id, message.external_id])),
            )
            if error:
                return Response({"error": error}, status=400)

            sent = Message.objects.create(
                organization=integration.organization,
                integration=integration,
                external_id=f"sent-{timezone.now().timestamp()}",
                direction="outbound",
                from_address=integration.config.get("username", ""),
                to_address=to_address,
                subject=subject,
                body_text=body,
                thread_id=message.thread_id or message.external_id,
                received_at=timezone.now(),
                is_read=True,
            )
            IntegrationLog.objects.create(
                integration=integration, direction="outbound",
                contact=to_address, message_type="email",
                content=f"Respuesta enviada: {subject}", status="success",
            )
            return Response(MessageSerializer(sent).data, status=201)

        return Response(
            {"error": f"Respuesta no soportada para canal {integration.channel_type}."},
            status=400,
        )


# ─── WhatsApp Templates ───────────────────────────────────────────────────────

class WhatsAppTemplateViewSet(viewsets.ModelViewSet):
    serializer_class = WhatsAppTemplateSerializer
    permission_classes = [IsReadOnlyOrAbove]

    def get_queryset(self):
        org = get_current_organization()
        return WhatsAppTemplate.objects.filter(organization=org)

    def perform_create(self, serializer):
        serializer.save(organization=get_current_organization())

    @action(detail=False, methods=["post"])
    def sync(self, request):
        """Pull the current status of every template from Meta (approved / rejected / paused…)."""
        org = get_current_organization()
        integration = Integration.objects.filter(organization=org, channel_type="whatsapp", status="connected").first()
        if not integration:
            return Response({"error": "No hay integración de WhatsApp conectada."}, status=400)
        waba_id      = integration.config.get("waba_id", "").strip()
        access_token = integration.config.get("access_token", "").strip()
        if not waba_id or not access_token:
            return Response({"error": "Configura el WABA ID y el Access Token en la integración de WhatsApp."}, status=400)

        remote, url = [], (
            f"{META_GRAPH_BASE}/{waba_id}/message_templates"
            "?fields=id,name,language,status,rejected_reason&limit=200"
        )
        try:
            while url and len(remote) < 2000:
                req = urllib.request.Request(url, headers={
                    "Authorization": f"Bearer {access_token}", "User-Agent": "OptimizaCRM/1.0",
                })
                with urllib.request.urlopen(req, timeout=15) as resp:
                    data = json.loads(resp.read().decode())
                remote.extend(data.get("data", []))
                url = (data.get("paging") or {}).get("next")
        except urllib.error.HTTPError as e:
            try:
                msg = json.loads(e.read().decode()).get("error", {}).get("message", str(e))
            except Exception:
                msg = str(e)
            return Response({"error": f"Meta respondió con un error: {msg}"}, status=400)
        except Exception as exc:
            return Response({"error": f"Error de conexión con Meta: {exc}"}, status=400)

        status_map = {"APPROVED": "approved", "REJECTED": "rejected", "PENDING": "pending",
                      "PAUSED": "paused", "DISABLED": "rejected", "IN_APPEAL": "pending"}
        by_id   = {str(t.get("id")): t for t in remote}
        by_name = {(t.get("name"), t.get("language")): t for t in remote}
        updated = 0
        for tpl in WhatsAppTemplate.objects.filter(organization=org).exclude(status="draft"):
            r = by_id.get(tpl.meta_template_id) or by_name.get((tpl.name, tpl.language))
            if not r:
                continue
            new_status = status_map.get((r.get("status") or "").upper(), tpl.status)
            reason = r.get("rejected_reason") or ""
            fields = {
                "status": new_status,
                "meta_template_id": str(r.get("id") or tpl.meta_template_id),
                "rejection_reason": "" if reason in ("NONE", "") or new_status != "rejected" else reason,
            }
            if any(getattr(tpl, k) != v for k, v in fields.items()):
                WhatsAppTemplate.objects.filter(id=tpl.id).update(**fields)
                updated += 1
        return Response({"updated": updated, "remote_templates": len(remote)})

    @action(detail=True, methods=["post"])
    def submit(self, request, pk=None):
        """Submit template to Meta Graph API for approval."""
        template = self.get_object()
        org = get_current_organization()

        # Get WhatsApp integration for this org
        try:
            integration = Integration.objects.get(organization=org, channel_type="whatsapp", status="connected")
        except Integration.DoesNotExist:
            return Response({"error": "No hay integración de WhatsApp conectada."}, status=400)

        waba_id = integration.config.get("waba_id", "").strip()
        access_token = integration.config.get("access_token", "").strip()

        if not waba_id:
            return Response({"error": "Configura el WABA ID en la integración de WhatsApp antes de enviar plantillas."}, status=400)
        if not access_token:
            return Response({"error": "La integración no tiene Access Token configurado."}, status=400)

        payload = json.dumps({
            "name": template.name,
            "category": template.category,
            "allow_category_change": True,
            "language": template.language,
            "components": _components_with_examples(template.components),
        }).encode()

        try:
            req = urllib.request.Request(
                f"https://graph.facebook.com/v19.0/{waba_id}/message_templates",
                data=payload,
                headers={
                    "Authorization": f"Bearer {access_token}",
                    "Content-Type": "application/json",
                    "User-Agent": "OptimizaCRM/1.0",
                },
                method="POST",
            )
            with urllib.request.urlopen(req, timeout=10) as resp:
                data = json.loads(resp.read().decode())
        except urllib.error.HTTPError as e:
            body = json.loads(e.read().decode())
            msg = body.get("error", {}).get("message", str(e))
            return Response({"error": f"Meta rechazó la plantilla: {msg}"}, status=400)
        except Exception as exc:
            logger.warning("WhatsApp template submit error: %s", exc)
            return Response({"error": "Error de conexión con Meta. Inténtalo de nuevo."}, status=400)

        template.meta_template_id = str(data.get("id", ""))
        meta_status = data.get("status", "PENDING").upper()
        template.status = {"PENDING": "pending", "APPROVED": "approved", "REJECTED": "rejected"}.get(meta_status, "pending")
        template.submitted_at = timezone.now()
        template.save(update_fields=["meta_template_id", "status", "submitted_at"])

        return Response(WhatsAppTemplateSerializer(template).data)


# ─── Public Widget views (no JWT required) ────────────────────────────────────

from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_http_methods
from django.http import HttpResponse, JsonResponse
import json


def _widget_cors_headers(response, request):
    origin = request.headers.get("Origin", "*")
    response["Access-Control-Allow-Origin"] = origin
    response["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
    response["Access-Control-Allow-Headers"] = "Content-Type"
    return response


@csrf_exempt
def widget_config(request):
    """GET /api/v1/widget/config/?token=<uuid>  — public, no auth"""
    if request.method == "OPTIONS":
        r = JsonResponse({})
        return _widget_cors_headers(r, request)

    token = request.GET.get("token")
    if not token:
        return JsonResponse({"error": "token required"}, status=400)

    try:
        from .models import WebWidget
        widget = WebWidget.objects.select_related("organization").get(
            token=token, is_active=True
        )
    except (WebWidget.DoesNotExist, Exception):
        return JsonResponse({"error": "widget not found"}, status=404)

    cfg = widget.config or {}
    r = JsonResponse({
        "mode":               widget.mode,
        "color":              cfg.get("color", "#EA580C"),
        "title":              cfg.get("title", "¿Podemos ayudarte?"),
        "subtitle":           cfg.get("subtitle", "Escríbenos y te contactamos pronto"),
        "button_text":        cfg.get("button_text", "Enviar mensaje"),
        "success_message":    cfg.get("success_message", "¡Gracias! Nos pondremos en contacto pronto."),
        "whatsapp_number":    cfg.get("whatsapp_number", ""),
        "whatsapp_message":   cfg.get("whatsapp_message", "Hola, me gustaría más información"),
        "contact_reasons":    cfg.get("contact_reasons", []),
        "org_name":           widget.organization.name,
    })
    return _widget_cors_headers(r, request)


@csrf_exempt
def widget_submit(request):
    """POST /api/v1/widget/submit/  — public, no auth"""
    if request.method == "OPTIONS":
        r = JsonResponse({})
        return _widget_cors_headers(r, request)

    if request.method != "POST":
        r = JsonResponse({"error": "method not allowed"}, status=405)
        return _widget_cors_headers(r, request)

    try:
        body = json.loads(request.body)
    except (json.JSONDecodeError, Exception):
        r = JsonResponse({"error": "invalid JSON"}, status=400)
        return _widget_cors_headers(r, request)

    token = body.get("token")
    if not token:
        r = JsonResponse({"error": "token required"}, status=400)
        return _widget_cors_headers(r, request)

    try:
        from .models import WebWidget
        widget = WebWidget.objects.select_related("organization").get(
            token=token, is_active=True
        )
    except (WebWidget.DoesNotExist, Exception):
        r = JsonResponse({"error": "widget not found"}, status=404)
        return _widget_cors_headers(r, request)

    name    = body.get("name", "").strip()
    email   = body.get("email", "").strip()
    phone   = body.get("phone", "").strip()
    company = body.get("company", "").strip()
    reason  = body.get("reason", "").strip()
    message = body.get("message", "").strip()

    if not name or not email:
        r = JsonResponse({"error": "name and email are required"}, status=400)
        return _widget_cors_headers(r, request)

    # Build notes combining reason and message
    notes_parts = []
    if reason:
        notes_parts.append(f"Motivo: {reason}")
    if message:
        notes_parts.append(message)
    notes = "[Widget] " + " · ".join(notes_parts) if notes_parts else ""

    # Create Lead
    from apps.crm.models import Lead
    parts = name.split(" ", 1)
    lead = Lead.objects.create(
        organization = widget.organization,
        first_name   = parts[0],
        last_name    = parts[1] if len(parts) > 1 else "",
        email        = email,
        phone        = phone,
        company      = company,
        source       = "website",
        status       = "new",
        notes        = notes,
    )

    # WhatsApp marketing consent (unchecked by default in the widget)
    from apps.crm.whatsapp_campaigns import is_truthy, record_opt_in
    if is_truthy(body.get("whatsapp_opt_in")):
        record_opt_in(
            lead, "web_form",
            consent_text=f"Acepto recibir mensajes de {widget.organization.name} por WhatsApp (widget web).",
            ip=(request.META.get("HTTP_X_FORWARDED_FOR", "").split(",")[0].strip() or request.META.get("REMOTE_ADDR", "")),
        )

    # Increment counter
    WebWidget.objects.filter(pk=widget.pk).update(
        lead_count=widget.lead_count + 1
    )

    r = JsonResponse({"ok": True})
    return _widget_cors_headers(r, request)


@csrf_exempt
def widget_manage(request):
    """
    GET  /api/v1/widget/manage/  — requires JWT (via DRF auth)
    POST /api/v1/widget/manage/  — create/update widget config
    """
    from rest_framework_simplejwt.authentication import JWTAuthentication
    from rest_framework.exceptions import AuthenticationFailed

    try:
        auth = JWTAuthentication()
        user_auth = auth.authenticate(request)
        if not user_auth:
            return JsonResponse({"error": "unauthorized"}, status=401)
        user, _ = user_auth
    except AuthenticationFailed:
        return JsonResponse({"error": "unauthorized"}, status=401)

    org_id = request.headers.get("X-Organization-ID")
    if not org_id:
        return JsonResponse({"error": "organization required"}, status=400)

    from apps.accounts.models import Organization
    try:
        org = Organization.objects.get(id=org_id)
    except Organization.DoesNotExist:
        return JsonResponse({"error": "organization not found"}, status=404)

    from .models import WebWidget

    if request.method == "GET":
        widget = WebWidget.objects.filter(organization=org).first()
        if not widget:
            return JsonResponse({"widget": None})
        return JsonResponse({"widget": {
            "id":         str(widget.id),
            "token":      str(widget.token),
            "mode":       widget.mode,
            "is_active":  widget.is_active,
            "lead_count": widget.lead_count,
            "config":     widget.config,
        }})

    if request.method == "POST":
        try:
            body = json.loads(request.body)
        except json.JSONDecodeError:
            return JsonResponse({"error": "invalid JSON"}, status=400)

        widget, _ = WebWidget.objects.get_or_create(organization=org)
        widget.mode      = body.get("mode", widget.mode)
        widget.is_active = body.get("is_active", widget.is_active)
        widget.config    = body.get("config", widget.config)
        widget.save()
        return JsonResponse({"widget": {
            "id":         str(widget.id),
            "token":      str(widget.token),
            "mode":       widget.mode,
            "is_active":  widget.is_active,
            "lead_count": widget.lead_count,
            "config":     widget.config,
        }})

    return JsonResponse({"error": "method not allowed"}, status=405)


# ─── Hub Widget — unified multi-channel config ────────────────────────────────

@csrf_exempt
def hub_config(request):
    """
    GET /api/v1/widget/hub/?token=<web-widget-uuid>
    Public — no auth. Returns all enabled channels for the org so hub-widget.js
    can render the channel selector in one request.
    """
    if request.method == "OPTIONS":
        return _widget_cors_headers(JsonResponse({}), request)

    token = request.GET.get("token")
    if not token:
        return _widget_cors_headers(JsonResponse({"error": "token required"}, status=400), request)

    # Look up by token only — is_active is checked per-channel below so Voice AI
    # and Hub de Contacto can be toggled independently without affecting each other.
    try:
        from .models import WebWidget
        web = WebWidget.objects.select_related("organization").get(token=token)
    except (WebWidget.DoesNotExist, Exception):
        return _widget_cors_headers(JsonResponse({"error": "widget not found"}, status=404), request)

    org = web.organization
    cfg = web.config or {}
    color = cfg.get("color", "#EA580C")

    channels = []

    # ── Voice AI — independent toggle (VoiceWidget.is_active) ─────────────────
    try:
        from .models import VoiceWidget
        voice = VoiceWidget.objects.get(organization=org, is_active=True)
        org_settings    = org.settings or {}
        vapi_public_key = org_settings.get("vapi_public_key", "")
        vcfg            = voice.config or {}
        channels.append({
            "type":             "voice",
            "label":            "Hablar con asistente",
            "subtitle":         vcfg.get("agent_name", "Asistente") + " — atención inmediata",
            "agent_name":       vcfg.get("agent_name", "Asistente"),
            "color":            vcfg.get("color", color),
            "assistant_id":     voice.vapi_assistant_id or "",
            "vapi_public_key":  vapi_public_key,
            "greeting":         vcfg.get("greeting", ""),
            "avatar_url":       vcfg.get("avatar_url", ""),
        })
    except Exception:
        pass  # Voice widget not configured or inactive — skip channel

    # ── Hub de Contacto (formulario) — toggle: WebWidget.is_active ────────────
    if web.is_active:
        channels.append({
            "type":             "form",
            "label":            cfg.get("title", "Envíanos un mensaje"),
            "subtitle":         cfg.get("subtitle", "Te respondemos pronto"),
            "button_text":      cfg.get("button_text", "Enviar mensaje"),
            "success_message":  cfg.get("success_message", "¡Gracias! Nos contactamos pronto."),
            "contact_reasons":  cfg.get("contact_reasons", []),
        })

    # ── WhatsApp — toggle independiente: cfg.whatsapp_enabled ─────────────────
    wa_number = cfg.get("whatsapp_number", "")
    if cfg.get("whatsapp_enabled") and wa_number:
        channels.append({
            "type":     "whatsapp",
            "label":    "WhatsApp",
            "subtitle": "Respuesta inmediata",
            "number":   wa_number.replace(" ", ""),
            "message":  cfg.get("whatsapp_message", "Hola, me gustaría más información"),
        })

    # ── Chatbot RAG — toggle: ChatbotWidget.is_active ─────────────────────────
    try:
        from apps.chatbot.models import ChatbotWidget
        chatbot, _ = ChatbotWidget.objects.get_or_create(organization=org)
        if chatbot.is_active:
            ccfg = chatbot.config or {}
            channels.append({
                "type":            "chatbot",
                "label":           chatbot.name or "Chat con IA",
                "subtitle":        "Respuestas instantáneas con IA",
                "token":           str(chatbot.token),
                "welcome_message": chatbot.welcome_message or "¡Hola! ¿En qué puedo ayudarte?",
                "color":           ccfg.get("color", "#0891b2"),
                "capture_lead":    ccfg.get("capture_lead", False),
            })
    except Exception as exc:
        logger.warning("hub_config: chatbot channel error for org %s: %s", org.id, exc)

    r = JsonResponse({
        "color":    color,
        "token":    str(web.token),
        "org_name": org.name,
        "channels": channels,
    })
    return _widget_cors_headers(r, request)


# ─── WhatsApp Webhook (public, no JWT) ───────────────────────────────────────

@csrf_exempt
def whatsapp_webhook(request):
    """
    GET  — Meta webhook verification challenge.
    POST — Incoming messages & delivery status updates from Meta.
    """
    if request.method == "GET":
        mode      = request.GET.get("hub.mode")
        challenge = request.GET.get("hub.challenge", "")
        token     = request.GET.get("hub.verify_token", "")

        if mode != "subscribe" or not token:
            return JsonResponse({"error": "invalid request"}, status=400)

        # Find the integration whose verify_token matches (any status)
        integration = Integration.objects.filter(
            channel_type="whatsapp",
            config__verify_token=token,
        ).first()

        if not integration:
            logger.warning("WhatsApp webhook: no integration found for verify_token=%s", token)
            return JsonResponse({"error": "token mismatch"}, status=403)

        return HttpResponse(challenge, content_type="text/plain")

    if request.method == "POST":
        try:
            payload = json.loads(request.body.decode("utf-8"))
        except (json.JSONDecodeError, Exception):
            return JsonResponse({"error": "invalid JSON"}, status=400)

        if payload.get("object") != "whatsapp_business_account":
            return JsonResponse({"ok": True})

        for entry in payload.get("entry", []):
            for change in entry.get("changes", []):
                if change.get("field") == "message_template_status_update":
                    _handle_template_status_update(entry.get("id", ""), change.get("value", {}))
                    continue
                if change.get("field") != "messages":
                    continue

                value           = change.get("value", {})
                phone_number_id = value.get("metadata", {}).get("phone_number_id", "")

                # Resolve integration by phone_number_id stored in config
                integration = Integration.objects.filter(
                    channel_type="whatsapp",
                    status="connected",
                    config__phone_number_id=phone_number_id,
                ).first()

                if not integration:
                    logger.warning(
                        "WhatsApp webhook: no integration for phone_number_id=%s", phone_number_id
                    )
                    continue

                # Delivery receipts: async failures of campaign messages (e.g. 131049)
                _handle_message_statuses(value.get("statuses", []))

                # Build wa_id → display name map from contacts array
                contacts_map = {
                    c["wa_id"]: c.get("profile", {}).get("name", c["wa_id"])
                    for c in value.get("contacts", [])
                }

                for msg in value.get("messages", []):
                    msg_type  = msg.get("type", "")
                    wa_id     = msg.get("from", "")
                    wa_msg_id = msg.get("id", "")
                    timestamp = int(msg.get("timestamp", 0))

                    body_text, extra_meta = _parse_whatsapp_message(msg)

                    sender_name  = contacts_map.get(wa_id, wa_id)
                    from_address = f"+{wa_id}"

                    try:
                        received_at = datetime.datetime.fromtimestamp(
                            timestamp, tz=datetime.timezone.utc
                        )
                    except Exception:
                        received_at = timezone.now()

                    _, created = Message.objects.get_or_create(
                        integration=integration,
                        external_id=wa_msg_id,
                        defaults={
                            "organization":  integration.organization,
                            "direction":     "inbound",
                            "from_address":  from_address,
                            "to_address":    "",
                            "subject":       f"WhatsApp de {sender_name}",
                            "body_text":     body_text,
                            "received_at":   received_at,
                            "metadata": {
                                "wa_id":       wa_id,
                                "sender_name": sender_name,
                                "msg_type":    msg_type,
                                **extra_meta,
                            },
                        },
                    )

                    if created:
                        IntegrationLog.objects.create(
                            integration=integration,
                            direction="inbound",
                            contact=from_address,
                            message_type="whatsapp",
                            content=body_text[:200],
                            status="success",
                        )
                        # "BAJA" / "STOP" / "Detener promociones" → opt the contact out of campaigns
                        if msg_type in ("text", "button", "interactive"):
                            from apps.crm.whatsapp_campaigns import apply_whatsapp_opt_out, is_opt_out_message
                            if is_opt_out_message(body_text):
                                changed = apply_whatsapp_opt_out(integration.organization, wa_id)
                                Message.objects.filter(integration=integration, external_id=wa_msg_id).update(
                                    metadata={
                                        "wa_id": wa_id, "sender_name": sender_name, "msg_type": msg_type,
                                        **extra_meta, "opt_out": True,
                                    },
                                )
                                logger.info("WhatsApp opt-out from %s (%s records)", wa_id, changed)

        return JsonResponse({"ok": True})

    return JsonResponse({"error": "method not allowed"}, status=405)
