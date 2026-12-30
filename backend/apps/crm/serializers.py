"""
Optimiza-CRM – CRM serializers
Copyright (c) 2024-2025 Nelson Alvarez / OptimizaPro
"""

import csv
import io
from rest_framework import serializers
from apps.accounts.serializers import UserSerializer
from .models import (
    Lead, Customer, Opportunity, Task, Activity,
    CalendarEvent, PipelineTemplate, PipelineStage,
    Team, TeamMembership, ConsumptionRecord, IncentiveProgram,
    WhatsAppCampaign,
)

WHATSAPP_CONSENT_FIELDS = [
    "whatsapp_opt_in", "whatsapp_opt_in_at", "whatsapp_opt_in_source",
    "whatsapp_opt_in_by_name", "whatsapp_opt_out_at",
]
WHATSAPP_CONSENT_READ_ONLY = ["whatsapp_opt_in_at", "whatsapp_opt_out_at"]


class WhatsAppConsentSerializerMixin(serializers.Serializer):
    """
    `whatsapp_opt_in` is writable; changing it records date, source and the
    user who did it (audit trail Meta may ask for). Optional input
    `whatsapp_opt_in_source` (manual | web_form | chat | import), default manual.
    """
    whatsapp_opt_in_by_name = serializers.SerializerMethodField()

    def get_whatsapp_opt_in_by_name(self, obj):
        user = getattr(obj, "whatsapp_opt_in_by", None)
        return (getattr(user, "full_name", "") or getattr(user, "email", "")) if user else ""

    def _pop_consent(self, validated_data):
        return validated_data.pop("whatsapp_opt_in", None), validated_data.pop("whatsapp_opt_in_source", None)

    def _apply_consent(self, instance, value, source):
        # Only act on real changes (a never-consented record saved with False is not an opt-out)
        if value is None or bool(value) == instance.whatsapp_opt_in:
            return instance
        request = self.context.get("request")
        instance.set_whatsapp_opt_in(bool(value), source or "manual", getattr(request, "user", None))
        instance.save(update_fields=instance.WHATSAPP_CONSENT_FIELDS + ["updated_at"])
        return instance

    def create(self, validated_data):
        value, source = self._pop_consent(validated_data)
        instance = super().create(validated_data)
        return self._apply_consent(instance, value or None, source)

    def update(self, instance, validated_data):
        value, source = self._pop_consent(validated_data)
        instance = super().update(instance, validated_data)
        return self._apply_consent(instance, value, source)


class LeadSerializer(WhatsAppConsentSerializerMixin, serializers.ModelSerializer):
    assigned_to_detail  = UserSerializer(source="assigned_to", read_only=True)
    full_name           = serializers.ReadOnlyField()
    engagement_score    = serializers.ReadOnlyField()
    opportunity_stage   = serializers.SerializerMethodField()
    opportunity_id      = serializers.SerializerMethodField()

    def get_opportunity_stage(self, obj):
        opp = obj.opportunities.order_by("-created_at").first()
        return opp.stage if opp else None

    def get_opportunity_id(self, obj):
        opp = obj.opportunities.order_by("-created_at").first()
        return str(opp.id) if opp else None

    class Meta:
        model  = Lead
        fields = [
            "id", "lead_ref_id", "first_name", "last_name", "full_name", "email", "phone",
            "company", "title", "source", "status", "score", "notes",
            "assigned_to", "assigned_to_detail", "custom_fields",
            "email_opens", "link_clicks", "page_visits", "engagement_score",
            "outbound_consent", "consent_date",
            *WHATSAPP_CONSENT_FIELDS,
            "opportunity_stage", "opportunity_id",
            "created_at", "updated_at",
        ]
        read_only_fields = ["id", "lead_ref_id", "score", "engagement_score", "created_at", "updated_at",
                            *WHATSAPP_CONSENT_READ_ONLY]


class CustomerSerializer(WhatsAppConsentSerializerMixin, serializers.ModelSerializer):
    assigned_to_detail = UserSerializer(source="assigned_to", read_only=True)

    class Meta:
        model  = Customer
        fields = [
            "id", "name", "email", "phone", "company", "status",
            "segment", "segment_auto",
            "churn_risk", "lifetime_value", "address", "notes",
            "assigned_to", "assigned_to_detail", "custom_fields",
            *WHATSAPP_CONSENT_FIELDS,
            "created_at", "updated_at",
        ]
        read_only_fields = ["id", "churn_risk", "created_at", "updated_at", *WHATSAPP_CONSENT_READ_ONLY]


class ConsumptionRecordSerializer(serializers.ModelSerializer):
    class Meta:
        model  = ConsumptionRecord
        fields = [
            "id", "customer", "amount", "date", "description",
            "category", "reference", "created_at",
        ]
        read_only_fields = ["id", "created_at"]


class IncentiveProgramSerializer(serializers.ModelSerializer):
    class Meta:
        model  = IncentiveProgram
        fields = [
            "id", "name", "description", "program_type", "target_segment",
            "min_amount", "reward_value", "rules", "is_active",
            "start_date", "end_date", "created_at", "updated_at",
        ]
        read_only_fields = ["id", "created_at", "updated_at"]


class WhatsAppCampaignSerializer(serializers.ModelSerializer):
    template_detail = serializers.SerializerMethodField()
    can_resume      = serializers.SerializerMethodField()

    def get_template_detail(self, obj):
        t = obj.template
        if not t:
            return None
        return {"id": str(t.id), "name": t.name, "language": t.language, "status": t.status, "components": t.components}

    def get_can_resume(self, obj):
        from .whatsapp_campaigns import is_stale
        return is_stale(obj)

    def validate_template(self, template):
        request = self.context.get("request")
        org = getattr(request, "organization", None) if request else None
        from core.middleware import get_current_organization
        org = org or get_current_organization()
        if template and org and template.organization_id != org.id:
            raise serializers.ValidationError("Plantilla no encontrada.")
        return template

    class Meta:
        model  = WhatsAppCampaign
        fields = [
            "id", "name", "message_template", "target_segment",
            "template", "template_detail", "template_params",
            "status", "scheduled_at", "sent_at",
            "sent_count", "failed_count", "recipient_count", "last_error", "can_resume",
            "created_at", "updated_at",
        ]
        read_only_fields = ["id", "status", "sent_at", "sent_count", "failed_count", "recipient_count",
                            "last_error", "created_at", "updated_at"]


class OpportunitySerializer(serializers.ModelSerializer):
    assigned_to_detail = UserSerializer(source="assigned_to", read_only=True)
    customer_name      = serializers.CharField(source="customer.name", read_only=True)

    class Meta:
        model  = Opportunity
        fields = [
            "id", "title", "description", "stage", "amount", "probability",
            "expected_close_date", "won_at", "lost_at", "lost_reason",
            "customer", "customer_name", "lead", "assigned_to", "assigned_to_detail",
            "pipeline_template", "created_at", "updated_at",
        ]
        read_only_fields = ["id", "won_at", "lost_at", "created_at", "updated_at"]


class TaskSerializer(serializers.ModelSerializer):
    assigned_to_detail = UserSerializer(source="assigned_to", read_only=True)

    class Meta:
        model  = Task
        fields = [
            "id", "title", "description", "priority", "status",
            "due_date", "reminder_at", "completed_at",
            "assigned_to", "assigned_to_detail", "created_by",
            "related_type", "related_id", "created_at", "updated_at",
        ]
        read_only_fields = ["id", "completed_at", "created_at", "updated_at"]
        extra_kwargs = {
            "assigned_to": {"required": False, "allow_null": True},
            "created_by":  {"required": False, "allow_null": True},
        }


class ActivitySerializer(serializers.ModelSerializer):
    user_detail = UserSerializer(source="user", read_only=True)

    class Meta:
        model  = Activity
        fields = [
            "id", "activity_type", "related_type", "related_id",
            "subject", "body", "metadata",
            "user", "user_detail", "created_at", "updated_at",
        ]
        read_only_fields = ["id", "created_at", "updated_at"]


class CalendarEventSerializer(serializers.ModelSerializer):
    class Meta:
        model  = CalendarEvent
        fields = [
            "id", "title", "description", "event_type", "status",
            "start_time", "end_time", "location",
            "related_type", "related_id", "is_all_day", "user",
            "created_at", "updated_at",
        ]
        read_only_fields = ["id", "created_at", "updated_at"]


class PipelineStageSerializer(serializers.ModelSerializer):
    class Meta:
        model  = PipelineStage
        fields = ["id", "name", "slug", "order", "color", "probability", "sla_hours", "is_won", "is_lost"]
        read_only_fields = ["id", "slug"]


class PipelineTemplateSerializer(serializers.ModelSerializer):
    stages            = PipelineStageSerializer(many=True, read_only=True)
    opportunity_count = serializers.SerializerMethodField()

    class Meta:
        model  = PipelineTemplate
        fields = [
            "id", "name", "description", "pipeline_type", "color",
            "is_active", "is_default", "stages", "opportunity_count", "created_at",
        ]
        read_only_fields = ["id", "created_at"]

    def get_opportunity_count(self, obj):
        return obj.opportunities.count()


class TeamMembershipSerializer(serializers.ModelSerializer):
    user_detail = UserSerializer(source="user", read_only=True)

    class Meta:
        model  = TeamMembership
        fields = ["id", "user", "user_detail", "role", "joined_at"]
        read_only_fields = ["id", "joined_at"]


class TeamSerializer(serializers.ModelSerializer):
    memberships  = TeamMembershipSerializer(many=True, read_only=True)
    member_count = serializers.SerializerMethodField()

    class Meta:
        model  = Team
        fields = ["id", "name", "description", "color", "memberships", "member_count", "created_at"]
        read_only_fields = ["id", "created_at"]

    def get_member_count(self, obj):
        return obj.memberships.count()


class BulkLeadActionSerializer(serializers.Serializer):
    ids         = serializers.ListField(child=serializers.UUIDField())
    action      = serializers.ChoiceField(choices=["delete", "assign", "update_status"])
    assigned_to = serializers.UUIDField(required=False)
    status      = serializers.CharField(required=False)


class CSVImportSerializer(serializers.Serializer):
    file = serializers.FileField()

    def validate_file(self, value):
        if not value.name.endswith(".csv"):
            raise serializers.ValidationError("El archivo debe ser CSV.")
        return value
