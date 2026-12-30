"""
Optimiza-CRM – CRM models
Copyright (c) 2024-2025 Nelson Alvarez / OptimizaPro
"""

import uuid
from django.db import models
from django.conf import settings
from core.models import TenantModel


class WhatsAppConsentFields(models.Model):
    """
    Explicit opt-in to receive marketing/business-initiated WhatsApp messages
    (Meta policy). Separate from the voice-call `outbound_consent`.
    Default is NO consent: campaigns only reach records with an opt-in.
    """
    OPT_IN_SOURCES = [
        ("manual",   "Registro manual"),
        ("web_form", "Formulario web"),
        ("chat",     "Conversación de WhatsApp"),
        ("import",   "Importación CSV"),
    ]

    whatsapp_opt_in        = models.BooleanField(default=False, verbose_name="Consentimiento WhatsApp")
    whatsapp_opt_in_at     = models.DateTimeField(null=True, blank=True)
    whatsapp_opt_in_source = models.CharField(max_length=20, choices=OPT_IN_SOURCES, blank=True)
    whatsapp_opt_in_by     = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True, related_name="+",
    )
    whatsapp_opt_out_at    = models.DateTimeField(null=True, blank=True, verbose_name="Baja de WhatsApp")

    class Meta:
        abstract = True

    def set_whatsapp_opt_in(self, value: bool, source: str = "manual", user=None):
        """Apply a consent change with its audit trail (does not save)."""
        from django.utils import timezone
        if value:
            self.whatsapp_opt_in        = True
            self.whatsapp_opt_in_at     = timezone.now()
            self.whatsapp_opt_in_source = source
            self.whatsapp_opt_in_by     = user if (user and user.is_authenticated) else None
            self.whatsapp_opt_out_at    = None
        else:
            self.whatsapp_opt_in     = False
            self.whatsapp_opt_out_at = timezone.now()

    WHATSAPP_CONSENT_FIELDS = [
        "whatsapp_opt_in", "whatsapp_opt_in_at", "whatsapp_opt_in_source",
        "whatsapp_opt_in_by", "whatsapp_opt_out_at",
    ]


class Lead(TenantModel, WhatsAppConsentFields):
    STATUS_CHOICES = [
        ("new",       "Nuevo"),
        ("contacted", "Contactado"),
        ("qualified", "Calificado"),
        ("converted", "Convertido"),
        ("lost",      "Perdido"),
    ]
    SOURCE_CHOICES = [
        ("web",         "Sitio web"),
        ("referral",    "Referido"),
        ("cold_call",   "Llamada en frío"),
        ("social",      "Redes sociales"),
        ("event",       "Evento"),
        ("whatsapp",    "WhatsApp"),
        ("voice_agent", "Agente de voz"),
        ("chatbot",     "Chatbot IA"),
        ("other",       "Otro"),
    ]

    assigned_to = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL,
        null=True, blank=True, related_name="assigned_leads",
    )
    first_name    = models.CharField(max_length=100)
    last_name     = models.CharField(max_length=100, blank=True)
    email         = models.EmailField(blank=True)
    phone         = models.CharField(max_length=30, blank=False, default="")
    company       = models.CharField(max_length=255, blank=True)
    client_id     = models.CharField(
        max_length=100, blank=True, default="",
        verbose_name="ID de cliente",
        help_text="Identificador propio del cliente (p. ej. número de expediente). "
                  "El agente de voz lo usa para vincular llamadas a registros existentes.",
    )
    lead_ref_id   = models.CharField(
        max_length=20, blank=True, default="", db_index=True,
        verbose_name="ID de referencia chatbot",
        help_text="Código OPT-XXXX asignado por el ChatBot IA al capturar el lead.",
    )
    title         = models.CharField(max_length=100, blank=True)
    source        = models.CharField(max_length=50, choices=SOURCE_CHOICES, default="web")
    status        = models.CharField(max_length=50, choices=STATUS_CHOICES, default="new")
    score         = models.IntegerField(default=0)
    outbound_consent = models.BooleanField(default=False, verbose_name="Consentimiento outbound")
    consent_date     = models.DateTimeField(null=True, blank=True, verbose_name="Fecha de consentimiento")
    notes         = models.TextField(blank=True)
    custom_fields = models.JSONField(default=dict, blank=True)

    # ── Engagement counters (updated by tracking integrations) ────────────────
    email_opens  = models.PositiveIntegerField(default=0, help_text="Número de veces que el lead abrió un email")
    link_clicks  = models.PositiveIntegerField(default=0, help_text="Número de clics en enlaces enviados")
    page_visits  = models.PositiveIntegerField(default=0, help_text="Número de visitas a páginas rastreadas")

    @property
    def engagement_score(self) -> int:
        """Puntuación de engagement 0-15 basada en interacciones acumuladas.

        Pesos:
          email_opens  → 2 pts c/u, máx 6  (3 aperturas para saturar)
          link_clicks  → 3 pts c/u, máx 6  (2 clics para saturar)
          page_visits  → 1 pt  c/u, máx 3  (3 visitas para saturar)
        Total máx: 15 pts
        """
        pts = (
            min(self.email_opens * 2, 6)
            + min(self.link_clicks * 3, 6)
            + min(self.page_visits * 1, 3)
        )
        return min(pts, 15)

    class Meta:
        db_table = "leads"
        ordering = ["-created_at"]
        indexes  = [
            models.Index(fields=["organization", "status"]),
            models.Index(fields=["organization", "assigned_to"]),
            models.Index(fields=["organization", "client_id"]),
        ]

    @property
    def full_name(self):
        return f"{self.first_name} {self.last_name}".strip()

    def __str__(self):
        return self.full_name or self.email


class Customer(TenantModel, WhatsAppConsentFields):
    STATUS_CHOICES = [
        ("active",   "Activo"),
        ("inactive", "Inactivo"),
        ("churned",  "Perdido"),
    ]
    SEGMENT_CHOICES = [
        ("basic",    "Básico"),
        ("frequent", "Frecuente"),
        ("vip",      "VIP"),
        ("premium",  "Premium"),
    ]

    assigned_to = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL,
        null=True, blank=True, related_name="assigned_customers",
    )
    name           = models.CharField(max_length=255)
    email          = models.EmailField(blank=True)
    phone          = models.CharField(max_length=20, blank=True)
    company        = models.CharField(max_length=255, blank=True)
    status         = models.CharField(max_length=50, choices=STATUS_CHOICES, default="active")
    segment        = models.CharField(max_length=20, choices=SEGMENT_CHOICES, default="basic")
    segment_auto   = models.BooleanField(default=True, help_text="Segmento asignado automáticamente por reglas")
    churn_risk     = models.FloatField(default=0.0)
    lifetime_value = models.DecimalField(max_digits=15, decimal_places=2, default=0)
    address        = models.TextField(blank=True)
    notes          = models.TextField(blank=True)
    custom_fields  = models.JSONField(default=dict, blank=True)

    class Meta:
        db_table = "customers"
        ordering = ["-created_at"]
        indexes  = [
            models.Index(fields=["organization", "segment"]),
            models.Index(fields=["organization", "status"]),
        ]

    def __str__(self):
        return self.name

    def recalculate_segment(self):
        """Auto-assign segment based on lifetime_value. Only runs when segment_auto=True."""
        if not self.segment_auto:
            return
        ltv = float(self.lifetime_value or 0)
        if ltv >= 5000:
            self.segment = "premium"
        elif ltv >= 2000:
            self.segment = "vip"
        elif ltv >= 500:
            self.segment = "frequent"
        else:
            self.segment = "basic"


class ConsumptionRecord(TenantModel):
    CATEGORY_CHOICES = [
        ("purchase", "Compra"),
        ("service",  "Servicio"),
        ("recharge", "Recarga"),
        ("other",    "Otro"),
    ]

    customer    = models.ForeignKey(Customer, on_delete=models.CASCADE, related_name="consumption_records")
    amount      = models.DecimalField(max_digits=15, decimal_places=2)
    date        = models.DateField()
    description = models.CharField(max_length=255, blank=True)
    category    = models.CharField(max_length=20, choices=CATEGORY_CHOICES, default="purchase")
    reference   = models.CharField(max_length=100, blank=True, help_text="# factura u otro identificador")

    class Meta:
        db_table = "consumption_records"
        ordering = ["-date", "-created_at"]
        indexes  = [
            models.Index(fields=["organization", "customer", "date"]),
        ]

    def __str__(self):
        return f"{self.customer.name} — {self.amount} ({self.date})"


class IncentiveProgram(TenantModel):
    TYPE_CHOICES = [
        ("points",   "Puntos"),
        ("discount", "Descuento"),
        ("gift",     "Regalo"),
        ("cashback", "Cashback"),
    ]
    SEGMENT_CHOICES = [("all", "Todos")] + Customer.SEGMENT_CHOICES

    created_by      = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
        related_name="created_incentive_programs",
    )
    name            = models.CharField(max_length=255)
    description     = models.TextField(blank=True)
    program_type    = models.CharField(max_length=20, choices=TYPE_CHOICES, default="points")
    target_segment  = models.CharField(max_length=20, choices=SEGMENT_CHOICES, default="all")
    min_amount      = models.DecimalField(max_digits=15, decimal_places=2, default=0,
                                          help_text="Consumo mínimo para calificar")
    reward_value    = models.DecimalField(max_digits=10, decimal_places=2, default=0,
                                          help_text="Valor del beneficio (% descuento, puntos, etc.)")
    rules           = models.JSONField(default=dict, blank=True,
                                       help_text="Reglas adicionales en formato JSON")
    is_active       = models.BooleanField(default=True)
    start_date      = models.DateField()
    end_date        = models.DateField(null=True, blank=True)

    class Meta:
        db_table = "incentive_programs"
        ordering = ["-created_at"]

    def __str__(self):
        return f"{self.name} ({self.program_type})"


class WhatsAppCampaign(TenantModel):
    STATUS_CHOICES = [
        ("draft",      "Borrador"),
        ("scheduled",  "Programada"),
        ("sending",    "Enviando"),
        ("paused",     "Pausada"),
        ("sent",       "Enviada"),
        ("failed",     "Fallida"),
    ]
    SEGMENT_CHOICES = [("all", "Todos")] + Customer.SEGMENT_CHOICES

    created_by       = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, blank=True,
        related_name="created_wa_campaigns",
    )
    name             = models.CharField(max_length=255)
    # Legacy free-text message (Meta does not deliver free text to cold contacts — kept for old campaigns)
    message_template = models.TextField(blank=True, help_text="Usar {{nombre}}, {{segmento}}, {{empresa}} como variables")
    # Approved Meta template used for the actual send
    template         = models.ForeignKey(
        "integrations.WhatsAppTemplate", on_delete=models.SET_NULL, null=True, blank=True, related_name="+",
    )
    # {"header": {"1": {"source": "nombre"}}, "body": {"1": {"source": "texto", "value": "..."}}}
    template_params  = models.JSONField(default=dict, blank=True)
    target_segment   = models.CharField(max_length=20, choices=SEGMENT_CHOICES, default="all")
    status           = models.CharField(max_length=20, choices=STATUS_CHOICES, default="draft")
    scheduled_at     = models.DateTimeField(null=True, blank=True)
    sent_at          = models.DateTimeField(null=True, blank=True)
    sent_count       = models.PositiveIntegerField(default=0)
    failed_count     = models.PositiveIntegerField(default=0)
    recipient_count  = models.PositiveIntegerField(default=0, help_text="Total de destinatarios al momento del envío")
    last_error       = models.TextField(blank=True)

    class Meta:
        db_table = "whatsapp_campaigns"
        ordering = ["-created_at"]

    def __str__(self):
        return f"{self.name} [{self.status}]"


class WhatsAppCampaignRecipient(models.Model):
    """One row per customer per campaign: idempotent sends, per-recipient result, frequency cap."""
    STATUS_CHOICES = [("sent", "Enviado"), ("failed", "Fallido")]

    id           = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    campaign     = models.ForeignKey(WhatsAppCampaign, on_delete=models.CASCADE, related_name="recipients")
    customer     = models.ForeignKey(Customer, on_delete=models.SET_NULL, null=True, blank=True, related_name="+")
    phone        = models.CharField(max_length=32)
    status       = models.CharField(max_length=10, choices=STATUS_CHOICES)
    wa_message_id = models.CharField(max_length=255, blank=True)
    error        = models.TextField(blank=True)
    sent_at      = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table        = "whatsapp_campaign_recipients"
        unique_together = [("campaign", "customer")]
        indexes         = [models.Index(fields=["customer", "status", "sent_at"])]

    def __str__(self):
        return f"{self.campaign_id} → {self.phone} [{self.status}]"


class Opportunity(TenantModel):
    STAGE_CHOICES = [
        ("new",         "Nuevo"),
        ("contacted",   "Contactado"),
        ("qualified",   "Calificado"),
        ("proposal",    "Propuesta"),
        ("negotiation", "Negociación"),
        ("won",         "Ganado"),
        ("lost",        "Perdido"),
    ]

    customer    = models.ForeignKey(Customer, on_delete=models.SET_NULL, null=True, blank=True, related_name="opportunities")
    lead        = models.ForeignKey(Lead,     on_delete=models.SET_NULL, null=True, blank=True, related_name="opportunities")
    assigned_to = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.SET_NULL,
        null=True, blank=True, related_name="assigned_opportunities",
    )
    pipeline_template = models.ForeignKey(
        "PipelineTemplate", on_delete=models.SET_NULL,
        null=True, blank=True, related_name="opportunities",
    )
    title               = models.CharField(max_length=255)
    description         = models.TextField(blank=True)
    stage               = models.CharField(max_length=50, choices=STAGE_CHOICES, default="new")
    amount              = models.DecimalField(max_digits=15, decimal_places=2, default=0)
    probability         = models.IntegerField(default=10)
    expected_close_date = models.DateField(null=True, blank=True)
    won_at              = models.DateTimeField(null=True, blank=True)
    lost_at             = models.DateTimeField(null=True, blank=True)
    lost_reason         = models.CharField(max_length=255, blank=True)

    class Meta:
        db_table = "opportunities"
        ordering = ["-created_at"]
        indexes  = [
            models.Index(fields=["organization", "stage"]),
            models.Index(fields=["organization", "expected_close_date"]),
        ]

    def __str__(self):
        return f"{self.title} ({self.stage})"


class Task(TenantModel):
    PRIORITY_CHOICES = [
        ("low",    "Baja"),
        ("medium", "Media"),
        ("high",   "Alta"),
        ("urgent", "Urgente"),
    ]
    STATUS_CHOICES = [
        ("pending",     "Pendiente"),
        ("in_progress", "En progreso"),
        ("completed",   "Completada"),
        ("cancelled",   "Cancelada"),
    ]

    assigned_to = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="assigned_tasks")
    created_by  = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, related_name="created_tasks")
    title        = models.CharField(max_length=255)
    description  = models.TextField(blank=True)
    priority     = models.CharField(max_length=20, choices=PRIORITY_CHOICES, default="medium")
    status       = models.CharField(max_length=20, choices=STATUS_CHOICES, default="pending")
    due_date     = models.DateTimeField(null=True, blank=True)
    reminder_at  = models.DateTimeField(null=True, blank=True)
    completed_at = models.DateTimeField(null=True, blank=True)
    related_type = models.CharField(max_length=50, blank=True)
    related_id   = models.UUIDField(null=True, blank=True)

    class Meta:
        db_table = "tasks"
        ordering = ["due_date", "-created_at"]
        indexes  = [models.Index(fields=["organization", "assigned_to", "due_date"])]

    def __str__(self):
        return f"{self.title} [{self.priority}]"


class Activity(TenantModel):
    TYPE_CHOICES = [
        ("call",          "Llamada"),
        ("email",         "Email"),
        ("meeting",       "Reunión"),
        ("note",          "Nota"),
        ("task",          "Tarea"),
        ("status_change", "Cambio de estado"),
    ]

    user          = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.SET_NULL, null=True, related_name="activities")
    activity_type = models.CharField(max_length=50, choices=TYPE_CHOICES)
    related_type  = models.CharField(max_length=50)
    related_id    = models.UUIDField()
    subject       = models.CharField(max_length=255, blank=True)
    body          = models.TextField(blank=True)
    metadata      = models.JSONField(default=dict, blank=True)

    class Meta:
        db_table = "activities"
        ordering = ["-created_at"]

    def __str__(self):
        return f"{self.activity_type}: {self.subject}"


class CalendarEvent(TenantModel):
    EVENT_TYPES = [
        ("meeting",   "Reunión"),
        ("call",      "Llamada"),
        ("follow_up", "Seguimiento"),
        ("task",      "Tarea"),
    ]

    user         = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="calendar_events")
    title        = models.CharField(max_length=255)
    description  = models.TextField(blank=True)
    event_type   = models.CharField(max_length=50, choices=EVENT_TYPES, default="meeting")
    start_time   = models.DateTimeField()
    end_time     = models.DateTimeField()
    location     = models.CharField(max_length=255, blank=True)
    related_type = models.CharField(max_length=50, blank=True)
    related_id   = models.UUIDField(null=True, blank=True)
    is_all_day   = models.BooleanField(default=False)

    STATUS_CHOICES = [
        ("confirmed",            "Confirmada"),
        ("pending_confirmation", "Pendiente de confirmación"),
        ("cancelled",            "Cancelada"),
    ]
    status = models.CharField(max_length=30, choices=STATUS_CHOICES, default="confirmed")

    class Meta:
        db_table = "calendar_events"
        ordering = ["start_time"]

    def __str__(self):
        return f"{self.title} ({self.event_type})"


class PipelineTemplate(TenantModel):
    TYPE_CHOICES = [
        ("sales",     "Ventas"),
        ("post_sale", "Post-Venta"),
        ("loyalty",   "Fidelización"),
        ("custom",    "Personalizado"),
    ]

    name          = models.CharField(max_length=100)
    description   = models.TextField(blank=True)
    pipeline_type = models.CharField(max_length=50, choices=TYPE_CHOICES, default="sales")
    color         = models.CharField(max_length=7, default="#EA580C")
    is_active     = models.BooleanField(default=True)
    is_default    = models.BooleanField(default=False)

    class Meta:
        db_table = "pipeline_templates"
        ordering = ["created_at"]

    def __str__(self):
        return f"{self.name} ({self.pipeline_type})"


class PipelineStage(models.Model):
    id       = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    pipeline = models.ForeignKey(PipelineTemplate, on_delete=models.CASCADE, related_name="stages")
    name     = models.CharField(max_length=100)
    slug     = models.SlugField(max_length=100)
    order    = models.PositiveIntegerField(default=0)
    color    = models.CharField(max_length=7, default="#6B7280")
    probability = models.PositiveSmallIntegerField(default=50)
    sla_hours   = models.PositiveSmallIntegerField(null=True, blank=True, help_text="Horas máximas de atención en esta etapa. Vacío = sin límite.")
    is_won   = models.BooleanField(default=False)
    is_lost  = models.BooleanField(default=False)

    class Meta:
        db_table     = "pipeline_stages"
        ordering     = ["order"]
        unique_together = ["pipeline", "slug"]

    def __str__(self):
        return f"{self.pipeline.name} → {self.name}"


# ─── Teams ────────────────────────────────────────────────────────────────────

class Team(TenantModel):
    name        = models.CharField(max_length=100)
    description = models.TextField(blank=True)
    color       = models.CharField(max_length=7, default="#f97316")

    class Meta:
        db_table = "teams"
        ordering = ["name"]

    def __str__(self):
        return self.name


class TeamMembership(models.Model):
    ROLE_CHOICES = [
        ("leader", "Líder"),
        ("member", "Miembro"),
    ]
    team      = models.ForeignKey(Team, on_delete=models.CASCADE, related_name="memberships")
    user      = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="team_memberships")
    role      = models.CharField(max_length=20, choices=ROLE_CHOICES, default="member")
    joined_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        db_table        = "team_memberships"
        unique_together = [["team", "user"]]

    def __str__(self):
        return f"{self.user} → {self.team}"
