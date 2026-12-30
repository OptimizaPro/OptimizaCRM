const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000/api/v1";

interface RequestOptions extends RequestInit {
  token?: string;
  orgId?: string;
  _retry?: boolean;
}

// ── Token refresh state ───────────────────────────────────────────────────────
// Holds the in-flight refresh promise so concurrent 401s share one refresh call.
let _refreshPromise: Promise<string> | null = null;

async function refreshAccessToken(refreshToken: string): Promise<string> {
  if (_refreshPromise) return _refreshPromise;

  _refreshPromise = fetch(`${API_URL}/auth/refresh/`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refresh: refreshToken }),
  })
    .then(async (res) => {
      if (!res.ok) throw new Error("Refresh failed");
      const data = await res.json();
      // Update persisted store with new tokens (import at call-time to avoid circular dep at module load)
      const { useAuthStore } = await import("@/store/auth");
      const { user, organization, tokens } = useAuthStore.getState();
      if (user && organization && tokens) {
        useAuthStore.getState().setAuth(user, organization, {
          access:  data.access,
          refresh: data.refresh ?? refreshToken, // simplejwt rotates refresh token
        });
      }
      return data.access as string;
    })
    .finally(() => { _refreshPromise = null; });

  return _refreshPromise;
}

class ApiClient {
  private getHeaders(options: RequestOptions = {}): HeadersInit {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (options.token) {
      headers["Authorization"] = `Bearer ${options.token}`;
    }
    if (options.orgId) {
      headers["X-Organization-ID"] = options.orgId;
    }
    return headers;
  }

  async request<T>(endpoint: string, options: RequestOptions = {}): Promise<T> {
    const { token, orgId, _retry, ...fetchOptions } = options;
    const response = await fetch(`${API_URL}${endpoint}`, {
      ...fetchOptions,
      headers: {
        ...this.getHeaders({ token, orgId }),
        ...(fetchOptions.headers as Record<string, string>),
      },
    });

    // ── Auto-refresh on 401 ──────────────────────────────────────────────────
    if (response.status === 401 && !_retry) {
      try {
        const { useAuthStore } = await import("@/store/auth");
        const { tokens, logout } = useAuthStore.getState();
        if (tokens?.refresh) {
          const newAccess = await refreshAccessToken(tokens.refresh);
          return this.request<T>(endpoint, { ...options, token: newAccess, _retry: true });
        }
        logout();
      } catch {
        const { useAuthStore } = await import("@/store/auth");
        useAuthStore.getState().logout();
      }
      throw new Error("Sesión expirada. Por favor inicia sesión de nuevo.");
    }

    if (!response.ok) {
      const error = await response.json().catch(() => ({ message: "Request failed" }));
      throw new Error(error.message || error.error || `HTTP ${response.status}`);
    }

    const contentType = response.headers.get("content-type");
    if (contentType?.includes("application/json")) {
      return response.json();
    }
    return response.text() as unknown as T;
  }

  get<T>(endpoint: string, options?: RequestOptions) {
    return this.request<T>(endpoint, { ...options, method: "GET" });
  }

  post<T>(endpoint: string, data?: unknown, options?: RequestOptions) {
    return this.request<T>(endpoint, {
      ...options,
      method: "POST",
      body: data ? JSON.stringify(data) : undefined,
    });
  }

  patch<T>(endpoint: string, data?: unknown, options?: RequestOptions) {
    return this.request<T>(endpoint, {
      ...options,
      method: "PATCH",
      body: data ? JSON.stringify(data) : undefined,
    });
  }

  put<T>(endpoint: string, data?: unknown, options?: RequestOptions) {
    return this.request<T>(endpoint, {
      ...options,
      method: "PUT",
      body: data ? JSON.stringify(data) : undefined,
    });
  }

  delete<T>(endpoint: string, options?: RequestOptions) {
    return this.request<T>(endpoint, { ...options, method: "DELETE" });
  }

  async upload<T>(endpoint: string, formData: FormData, options: RequestOptions = {}): Promise<T> {
    const { token, orgId } = options;
    const headers: Record<string, string> = {};
    if (token)  headers["Authorization"]    = `Bearer ${token}`;
    if (orgId)  headers["X-Organization-ID"] = orgId;
    const response = await fetch(`${API_URL}${endpoint}`, { method: "POST", headers, body: formData });
    if (!response.ok) {
      const error = await response.json().catch(() => ({ message: "Request failed" }));
      throw new Error(error.message || error.error || `HTTP ${response.status}`);
    }
    return response.json();
  }

  /** GET a binary resource (auth headers included) and return it as a Blob. Retries once after a token refresh. */
  async getBlob(endpoint: string, options: RequestOptions = {}): Promise<Blob> {
    const { token, orgId } = options;
    const response = await fetch(`${API_URL}${endpoint}`, {
      headers: this.getHeaders({ token, orgId }) as HeadersInit,
    });
    if (response.status === 401 && !options._retry) {
      const { useAuthStore } = await import("@/store/auth");
      const { tokens } = useAuthStore.getState();
      if (tokens?.refresh) {
        const newAccess = await refreshAccessToken(tokens.refresh);
        return this.getBlob(endpoint, { ...options, token: newAccess, _retry: true });
      }
    }
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.error || error.message || `HTTP ${response.status}`);
    }
    return response.blob();
  }

  async download(endpoint: string, filename: string, options: RequestOptions = {}): Promise<void> {
    const response = await fetch(`${API_URL}${endpoint}`, {
      headers: this.getHeaders(options) as HeadersInit,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const blob = await response.blob();
    const url  = URL.createObjectURL(blob);
    const a    = document.createElement("a");
    a.href     = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
  }
}

export const api = new ApiClient();

export interface PaginatedResponse<T> {
  count: number;
  next: string | null;
  previous: string | null;
  results: T[];
}

export interface AuthTokens {
  access: string;
  refresh: string;
}

export interface User {
  id: string;
  email: string;
  first_name: string;
  last_name: string;
  full_name: string;
  avatar?: string;
  is_staff?: boolean;
  role?: string;
  current_organization?: Organization;
}

export interface Organization {
  id: string;
  name: string;
  slug: string;
  plan: string;
  settings?: Record<string, unknown>;
}

export interface Membership {
  id: string;
  role: string;
  organization: Organization;
}

/** Explicit WhatsApp marketing opt-in (Meta policy) with its audit trail. */
export interface WhatsAppConsent {
  whatsapp_opt_in: boolean;
  whatsapp_opt_in_at: string | null;
  whatsapp_opt_in_source: "" | "manual" | "web_form" | "chat" | "import";
  whatsapp_opt_in_by_name: string;
  whatsapp_opt_out_at: string | null;
}

export interface Lead extends Partial<WhatsAppConsent> {
  id: string;
  lead_ref_id?: string;
  first_name: string;
  last_name: string;
  full_name: string;
  email: string;
  phone: string;
  company: string;
  title: string;
  source: string;
  status: string;
  score: number;
  notes: string;
  email_opens: number;
  link_clicks: number;
  page_visits: number;
  engagement_score: number;
  outbound_consent: boolean;
  consent_date: string | null;
  opportunity_stage: string | null;
  opportunity_id: string | null;
  created_at: string;
  updated_at: string;
}

export type CustomerSegment = "basic" | "frequent" | "vip" | "premium";

export interface Customer extends Partial<WhatsAppConsent> {
  id: string;
  name: string;
  email: string;
  phone: string;
  company: string;
  status: string;
  segment: CustomerSegment;
  segment_auto: boolean;
  churn_risk: number;
  lifetime_value: string;
  address: string;
  notes: string;
  created_at: string;
  updated_at: string;
}

export interface ConsumptionRecord {
  id: string;
  customer: string;
  amount: string;
  date: string;
  description: string;
  category: "purchase" | "service" | "recharge" | "other";
  reference: string;
  created_at: string;
}

export interface ConsumptionSummary {
  records: ConsumptionRecord[];
  total: number;
  count: number;
}

export interface ConsumptionPeriodData {
  total:       number;
  count:       number;
  by_category: Record<string, number>;
  label:       string;
}

export interface ConsumptionSummaryComparison {
  current:   ConsumptionPeriodData;
  compare:   ConsumptionPeriodData;
  delta_pct: number | null;
  trend:     "up" | "down" | "neutral";
}

export interface CustomerProductionRow {
  id:        string;
  name:      string;
  company:   string;
  segment:   string;
  total:     number;
  count:     number;
  share_pct: number;
}

export interface ProductionSummary {
  period_label:   string;
  total:          number;
  customer_count: number;
  avg_per_client: number;
  customers:      CustomerProductionRow[];
}

export interface IncentiveProgram {
  id: string;
  name: string;
  description: string;
  program_type: "points" | "discount" | "gift" | "cashback";
  target_segment: "all" | CustomerSegment;
  min_amount: string;
  reward_value: string;
  rules: Record<string, unknown>;
  is_active: boolean;
  start_date: string;
  end_date: string | null;
  created_at: string;
  updated_at: string;
}

export type WACampaignStatus = "draft" | "scheduled" | "sending" | "paused" | "sent" | "failed";

/** How a template variable {{n}} is filled for each customer. */
export interface WAParamSpec {
  source: "nombre" | "empresa" | "segmento" | "texto";
  value?: string;
}

export interface WhatsAppCampaign {
  id: string;
  name: string;
  message_template: string; // legacy free text (not sendable)
  target_segment: "all" | CustomerSegment;
  template: string | null;
  template_detail: { id: string; name: string; language: string; status: string; components: TemplateComponent[] } | null;
  template_params: { header?: Record<string, WAParamSpec>; body?: Record<string, WAParamSpec> };
  status: WACampaignStatus;
  scheduled_at: string | null;
  sent_at: string | null;
  sent_count: number;
  failed_count: number;
  recipient_count: number;
  last_error: string;
  can_resume: boolean;
  created_at: string;
  updated_at: string;
}

export interface WACampaignAudience {
  total: number;
  eligible: number;
  no_consent: number;
  opted_out: number;
  no_phone: number;
  recently_contacted: number;
  already_processed: number;
  frequency_cap_days: number;
}

export interface WACampaignReadiness {
  whatsapp_connected: boolean;
  approved_templates: number;
  pending_templates: number;
  customers_with_consent: number;
}

export interface WANumberHealth {
  available: boolean;
  error?: string;
  display_phone?: string;
  verified_name?: string;
  quality_rating?: "GREEN" | "YELLOW" | "RED" | "UNKNOWN";
  messaging_tier?: string;
  daily_limit?: number | null;
  status?: string;
}

export interface WACampaignResult {
  customer: string;
  phone: string;
  status: "sent" | "failed";
  error: string;
  sent_at: string;
}

export type OppStage = "new" | "contacted" | "qualified" | "proposal" | "negotiation" | "won" | "lost";

export interface Opportunity {
  id: string;
  title: string;
  stage: OppStage;
  amount: string;
  probability: number;
  expected_close_date: string | null;
  description: string;
  lost_reason: string;
  customer_name?: string;
  lead?: string | null;
  assigned_to: string | null;
  assigned_to_detail: {
    id: string;
    email: string;
    first_name: string;
    last_name: string;
    full_name: string;
    avatar?: string;
  } | null;
  created_at: string;
  updated_at: string;
}

export type TaskStatus   = "pending" | "in_progress" | "completed" | "cancelled";
export type TaskPriority = "low" | "medium" | "high" | "urgent";

export interface Task {
  id:           string;
  title:        string;
  description:  string;
  priority:     TaskPriority;
  status:       TaskStatus;
  due_date:     string | null;
  reminder_at:  string | null;
  completed_at: string | null;
  assigned_to:  string | null;
  assigned_to_detail: {
    id: string;
    email: string;
    first_name: string;
    last_name: string;
    full_name: string;
    avatar?: string;
  } | null;
  created_by:   string | null;
  related_type: string;
  related_id:   string | null;
  created_at:   string;
  updated_at:   string;
}

export interface PipelineStage {
  id: string;
  name: string;
  slug: string;
  order: number;
  color: string;
  probability: number;
  sla_hours: number | null;
  is_won: boolean;
  is_lost: boolean;
}

export interface PipelineTemplate {
  id: string;
  name: string;
  description: string;
  pipeline_type: 'sales' | 'post_sale' | 'loyalty' | 'custom';
  color: string;
  is_active: boolean;
  is_default: boolean;
  stages: PipelineStage[];
  opportunity_count: number;
  created_at: string;
}

export interface PeriodMetric {
  value:    number;
  previous: number;
  change:   number | null;   // null when previous = 0 (undefined %)
  trend:    "up" | "down" | "neutral";
}

export interface DashboardData {
  period_label:  string;
  compare_label: string;
  revenue: {
    total:          number;
    monthly:        number;
    pipeline_value: number;
    period:         PeriodMetric;
  };
  sales: {
    total_leads:        number;
    converted_leads:    number;
    open_opportunities: number;
    won_deals:          number;
    lost_deals:         number;
    period_leads:       PeriodMetric;
    period_won:         PeriodMetric;
  };
  conversion: {
    lead_conversion_rate: number;
    win_rate:             number;
    period_conversion:    PeriodMetric;
  };
  customers: {
    total:      number;
    active:     number;
    at_risk:    number;
    period_new: PeriodMetric;
  };
  tasks: {
    pending:             number;
    overdue:             number;
    completed_this_month: number;
    period_done:         PeriodMetric;
  };
  recent_activities: Array<{
    id: string;
    activity_type: string;
    subject: string;
    created_at: string;
    user__email: string;
  }>;
}

export interface IntegrationLog {
  id: string;
  direction: 'inbound' | 'outbound';
  contact: string;
  message_type: string;
  content: string;
  status: string;
  created_at: string;
}

export interface Integration {
  id: string;
  channel_type: 'whatsapp' | 'email' | 'facebook' | 'instagram' | 'telegram' | 'sms';
  channel_type_display: string;
  name: string;
  config: Record<string, string>;
  status: 'disconnected' | 'connected' | 'error' | 'pending';
  status_display: string;
  is_active: boolean;
  connected_at: string | null;
  last_sync_at: string | null;
  error_message: string;
  recent_logs: IntegrationLog[];
  created_at: string;
}

export interface MembershipDetail {
  id: string;
  role: string;
  is_active: boolean;
  joined_at: string;
  user: User;
}

export const settingsApi = {
  updateProfile: (token: string, orgId: string, data: Partial<Pick<User, 'first_name' | 'last_name' | 'email'>>) =>
    api.patch<User>('/auth/me/', data, { token, orgId }),

  changePassword: (token: string, orgId: string, data: { current_password: string; new_password: string }) =>
    api.post<{ message: string }>('/auth/change-password/', data, { token, orgId }),

  updateOrganization: (token: string, orgId: string, data: Partial<Organization>) =>
    api.patch<Organization>(`/organizations/${orgId}/`, data, { token, orgId }),

  getMembers: (token: string, orgId: string) =>
    api.get<MembershipDetail[]>(`/organizations/${orgId}/members/`, { token, orgId }),

  inviteMember: (token: string, orgId: string, data: { email: string; role: string; first_name?: string; last_name?: string }) =>
    api.post<MembershipDetail>(`/organizations/${orgId}/members/`, data, { token, orgId }),

  updateMemberRole: (token: string, orgId: string, membershipId: string, role: string) =>
    api.patch<MembershipDetail>(`/organizations/${orgId}/members/${membershipId}/`, { role }, { token, orgId }),

  removeMember: (token: string, orgId: string, membershipId: string) =>
    api.delete(`/organizations/${orgId}/members/${membershipId}/`, { token, orgId }),

  uploadAvatar: async (token: string, orgId: string, file: File): Promise<User> => {
    const form = new FormData();
    form.append("avatar", file);
    const res = await fetch(`${apiUrl}/auth/me/`, {
      method: "PATCH",
      headers: { Authorization: `Bearer ${token}`, "X-Organization-ID": orgId },
      body: form,
    });
    if (!res.ok) throw new Error("No se pudo subir la foto");
    return res.json() as Promise<User>;
  },
};

export const authApi = {
  register: (data: {
    email: string;
    password: string;
    first_name: string;
    last_name: string;
    organization_name: string;
  }) => api.post<{ email_verified: boolean; email: string }>("/auth/register/", data),

  login: (data: { email: string; password: string }) =>
    api.post<{ user: User; memberships: Membership[]; tokens: AuthTokens }>("/auth/login/", data),

  logout: (refresh: string, token: string, orgId: string) =>
    api.post("/auth/logout/", { refresh }, { token, orgId }),

  me: (token: string, orgId: string) => api.get<User>("/auth/me/", { token, orgId }),

  forgotPassword: (email: string) =>
    api.post<{ message: string }>("/auth/forgot-password/", { email }),

  validateInvite: (token: string) =>
    api.get<{ email: string; organization_name: string; role: string }>(`/auth/accept-invite/?token=${token}`),

  acceptInvite: (data: { token: string; password: string; first_name: string; last_name: string }) =>
    api.post<{ user: User; organization: Organization; tokens: AuthTokens; membership: Membership | null }>("/auth/accept-invite/", data),

  verifyEmail: async (token: string): Promise<{ message: string }> => {
    const res = await fetch(
      `${API_URL}/auth/verify-email/?token=${encodeURIComponent(token)}`,
      { method: "GET", headers: { "Content-Type": "application/json" } },
    );
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || data.message || `HTTP ${res.status}`);
    return data;
  },

  resendVerification: async (email: string): Promise<{ message: string }> => {
    const res = await fetch(`${API_URL}/auth/resend-verification/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || data.message || `HTTP ${res.status}`);
    return data;
  },
};

export interface SalesGoal {
  id: string;
  user: string;
  user_name: string;
  period: "monthly" | "quarterly";
  year: number;
  month: number | null;
  quarter: number | null;
  target_revenue: string;
  target_deals: number;
}

export interface TeamMember {
  user_id: string;
  name: string;
  role: string;
  leads_assigned: number;
  leads_converted: number;
  deals_won: number;
  deals_won_month: number;
  revenue: number;
  revenue_month: number;
  tasks_completed: number;
  target_revenue: number;
  target_deals: number;
  attainment_pct: number | null;
}

export interface StageData {
  stage: string;
  count: number;
  value: number;
  avg_deal_size: number;
  weighted_value: number;
  avg_probability: number;
}

export interface CloseRateData {
  period: string;
  new_leads: number;
  deals_won: number;
  close_rate: number;
}

export const goalsApi = {
  getAll: (token: string, orgId: string) =>
    api.get<{ results: SalesGoal[] }>("/goals/", { token, orgId }),

  create: (token: string, orgId: string, data: Partial<SalesGoal>) =>
    api.post<SalesGoal>("/goals/", data, { token, orgId }),

  update: (token: string, orgId: string, id: string, data: Partial<SalesGoal>) =>
    api.patch<SalesGoal>(`/goals/${id}/`, data, { token, orgId }),

  delete: (token: string, orgId: string, id: string) =>
    api.delete(`/goals/${id}/`, { token, orgId }),
};

export const crmApi = {
  getDashboard: (token: string, orgId: string, year: number, month: number, compareYear: number, compareMonth: number) =>
    api.get<DashboardData>(`/dashboard/?year=${year}&month=${month}&compare_year=${compareYear}&compare_month=${compareMonth}`, { token, orgId }),

  getLeads: (token: string, orgId: string, params?: string) =>
    api.get<PaginatedResponse<Lead>>(`/leads/${params ? `?${params}` : ""}`, { token, orgId }),

  getLead: (token: string, orgId: string, id: string) =>
    api.get<Lead>(`/leads/${id}/`, { token, orgId }),

  createLead: (token: string, orgId: string, data: Partial<Lead>) =>
    api.post<Lead>("/leads/", data, { token, orgId }),

  updateLead: (token: string, orgId: string, id: string, data: Partial<Lead>) =>
    api.patch<Lead>(`/leads/${id}/`, data, { token, orgId }),

  deleteLead: (token: string, orgId: string, id: string) =>
    api.delete(`/leads/${id}/`, { token, orgId }),

  convertToOpportunity: (token: string, orgId: string, id: string) =>
    api.post<Opportunity>(`/leads/${id}/convert-to-opportunity/`, {}, { token, orgId }),

  convertToCustomer: (token: string, orgId: string, id: string) =>
    api.post<Customer & { created: boolean }>(`/leads/${id}/convert-to-customer/`, {}, { token, orgId }),

  getCustomers: (token: string, orgId: string, params?: string) =>
    api.get<PaginatedResponse<Customer>>(`/customers/${params ? `?${params}` : ""}`, { token, orgId }),

  getCustomer: (token: string, orgId: string, id: string) =>
    api.get<Customer>(`/customers/${id}/`, { token, orgId }),

  createCustomer: (token: string, orgId: string, data: Partial<Customer>) =>
    api.post<Customer>("/customers/", data, { token, orgId }),

  updateCustomer: (token: string, orgId: string, id: string, data: Partial<Customer>) =>
    api.patch<Customer>(`/customers/${id}/`, data, { token, orgId }),

  deleteCustomer: (token: string, orgId: string, id: string) =>
    api.delete(`/customers/${id}/`, { token, orgId }),

  getConsumptionSummary: (token: string, orgId: string, customerId: string, year: number, month: number, compareYear: number, compareMonth: number) =>
    api.get<ConsumptionSummaryComparison>(
      `/customers/${customerId}/consumption-summary/?year=${year}&month=${month}&compare_year=${compareYear}&compare_month=${compareMonth}`,
      { token, orgId }
    ),

  getProductionSummary: (token: string, orgId: string, year: number, month: number) =>
    api.get<ProductionSummary>(`/customers/production-summary/?year=${year}&month=${month}`, { token, orgId }),

  getConsumption: (token: string, orgId: string, customerId: string, params?: { date_from?: string; date_to?: string }) => {
    const qs = new URLSearchParams();
    if (params?.date_from) qs.set("date_from", params.date_from);
    if (params?.date_to)   qs.set("date_to",   params.date_to);
    const q = qs.toString();
    return api.get<ConsumptionSummary>(`/customers/${customerId}/consumption/${q ? `?${q}` : ""}`, { token, orgId });
  },

  addConsumption: (token: string, orgId: string, customerId: string, data: Partial<ConsumptionRecord>) =>
    api.post<ConsumptionRecord>(`/customers/${customerId}/consumption/`, data, { token, orgId }),

  deleteConsumption: (token: string, orgId: string, customerId: string, recordId: string) =>
    api.delete(`/customers/${customerId}/consumption/${recordId}/`, { token, orgId }),

  updateSegment: (token: string, orgId: string, customerId: string, segment: CustomerSegment) =>
    api.patch<Customer>(`/customers/${customerId}/segment/`, { segment }, { token, orgId }),

  getSegmentSummary: (token: string, orgId: string) =>
    api.get<Record<string, { label: string; count: number; total_ltv: number }>>("/customers/by-segment/", { token, orgId }),

  getIncentives: (token: string, orgId: string, params?: string) =>
    api.get<PaginatedResponse<IncentiveProgram>>(`/incentives/${params ? `?${params}` : ""}`, { token, orgId }),

  createIncentive: (token: string, orgId: string, data: Partial<IncentiveProgram>) =>
    api.post<IncentiveProgram>("/incentives/", data, { token, orgId }),

  updateIncentive: (token: string, orgId: string, id: string, data: Partial<IncentiveProgram>) =>
    api.patch<IncentiveProgram>(`/incentives/${id}/`, data, { token, orgId }),

  deleteIncentive: (token: string, orgId: string, id: string) =>
    api.delete(`/incentives/${id}/`, { token, orgId }),

  getWACampaigns: (token: string, orgId: string, params?: string) =>
    api.get<PaginatedResponse<WhatsAppCampaign>>(`/wa-campaigns/${params ? `?${params}` : ""}`, { token, orgId }),

  createWACampaign: (token: string, orgId: string, data: Partial<WhatsAppCampaign>) =>
    api.post<WhatsAppCampaign>("/wa-campaigns/", data, { token, orgId }),

  updateWACampaign: (token: string, orgId: string, id: string, data: Partial<WhatsAppCampaign>) =>
    api.patch<WhatsAppCampaign>(`/wa-campaigns/${id}/`, data, { token, orgId }),

  deleteWACampaign: (token: string, orgId: string, id: string) =>
    api.delete(`/wa-campaigns/${id}/`, { token, orgId }),

  previewWACampaign: (token: string, orgId: string, id: string) =>
    api.post<{ rendered: string; recipient: { name: string; phone: string; segment: string } | null }>(
      `/wa-campaigns/${id}/preview/`, {}, { token, orgId }
    ),

  sendWACampaign: (token: string, orgId: string, id: string) =>
    api.post<WhatsAppCampaign>(`/wa-campaigns/${id}/send/`, {}, { token, orgId }),

  resumeWACampaign: (token: string, orgId: string, id: string) =>
    api.post<WhatsAppCampaign>(`/wa-campaigns/${id}/resume/`, {}, { token, orgId }),

  getWACampaignAudience: (token: string, orgId: string, params: { segment?: string; campaign?: string }) =>
    api.get<WACampaignAudience>(
      `/wa-campaigns/audience/?${new URLSearchParams(params as Record<string, string>).toString()}`,
      { token, orgId },
    ),

  getWACampaignReadiness: (token: string, orgId: string) =>
    api.get<WACampaignReadiness>("/wa-campaigns/readiness/", { token, orgId }),

  testWACampaign: (token: string, orgId: string, id: string, phone: string) =>
    api.post<{ ok: boolean }>(`/wa-campaigns/${id}/test/`, { phone }, { token, orgId }),

  getWANumberHealth: (token: string, orgId: string) =>
    api.get<WANumberHealth>("/wa-campaigns/number-health/", { token, orgId }),

  getWACampaignResults: (token: string, orgId: string, id: string) =>
    api.get<WACampaignResult[]>(`/wa-campaigns/${id}/results/`, { token, orgId }),

  getOpportunities: (token: string, orgId: string, params?: {
    stage?:       string;
    search?:      string;
    page?:        number;
    page_size?:   number;
    assigned_to?: string;
  }) => {
    const qs = new URLSearchParams();
    if (params?.stage)       qs.set("stage",       params.stage);
    if (params?.search)      qs.set("search",      params.search);
    if (params?.page)        qs.set("page",        String(params.page));
    if (params?.page_size)   qs.set("page_size",   String(params.page_size));
    if (params?.assigned_to) qs.set("assigned_to", params.assigned_to);
    const q = qs.toString();
    return api.get<PaginatedResponse<Opportunity>>(`/opportunities/${q ? `?${q}` : ""}`, { token, orgId });
  },

  createOpportunity: (token: string, orgId: string, data: Partial<Opportunity>) =>
    api.post<Opportunity>("/opportunities/", data, { token, orgId }),

  updateOpportunity: (token: string, orgId: string, id: string, data: Partial<Opportunity>) =>
    api.patch<Opportunity>(`/opportunities/${id}/`, data, { token, orgId }),

  deleteOpportunity: (token: string, orgId: string, id: string) =>
    api.delete(`/opportunities/${id}/`, { token, orgId }),

  getPipeline: (token: string, orgId: string) =>
    api.get<Record<string, { count: number; total_amount: number; opportunities: Opportunity[] }>>(
      "/opportunities/pipeline/",
      { token, orgId }
    ),

  updateOpportunityStage: (token: string, orgId: string, id: string, stage: string) =>
    api.patch<Opportunity>(`/opportunities/${id}/stage/`, { stage }, { token, orgId }),

  getTasks: (token: string, orgId: string, params?: {
    status?:    string;
    priority?:  string;
    search?:    string;
    page?:      number;
    page_size?: number;
  }) => {
    const qs = new URLSearchParams();
    if (params?.status)    qs.set("status",     params.status);
    if (params?.priority)  qs.set("priority",   params.priority);
    if (params?.search)    qs.set("search",     params.search);
    if (params?.page)      qs.set("page",       String(params.page));
    if (params?.page_size) qs.set("page_size",  String(params.page_size));
    const q = qs.toString();
    return api.get<PaginatedResponse<Task>>(`/tasks/${q ? `?${q}` : ""}`, { token, orgId });
  },

  createTask: (token: string, orgId: string, data: Partial<Task>) =>
    api.post<Task>("/tasks/", data, { token, orgId }),

  updateTask: (token: string, orgId: string, id: string, data: Partial<Task>) =>
    api.patch<Task>(`/tasks/${id}/`, data, { token, orgId }),

  deleteTask: (token: string, orgId: string, id: string) =>
    api.delete(`/tasks/${id}/`, { token, orgId }),

  completeTask: (token: string, orgId: string, id: string) =>
    api.patch<Task>(`/tasks/${id}/complete/`, {}, { token, orgId }),

  reopenTask: (token: string, orgId: string, id: string) =>
    api.patch<Task>(`/tasks/${id}/reopen/`, {}, { token, orgId }),

  updateTaskStatus: (token: string, orgId: string, id: string, status: TaskStatus) =>
    api.patch<Task>(`/tasks/${id}/status/`, { status }, { token, orgId }),

  getRevenueAnalytics: (token: string, orgId: string) =>
    api.get<{ data: Array<{ period: string; revenue: number }> }>("/analytics/revenue/", { token, orgId }),

  getPipelineAnalytics: (token: string, orgId: string) =>
    api.get<{ funnel: Array<{ stage: string; count: number; value: number }> }>(
      "/analytics/pipeline/",
      { token, orgId }
    ),

  getTeamPerformance: (token: string, orgId: string, year?: number, month?: number, teamId?: string) => {
    const qs = new URLSearchParams();
    if (year)   qs.set("year",    String(year));
    if (month)  qs.set("month",   String(month));
    if (teamId) qs.set("team_id", teamId);
    const q = qs.toString();
    return api.get<{ team: TeamMember[]; team_goal: TeamGoal_ | null; year: number; month: number }>(
      `/analytics/team/${q ? `?${q}` : ""}`,
      { token, orgId },
    );
  },

  getStagesSummary: (token: string, orgId: string) =>
    api.get<{ stages: StageData[]; win_rate: number; close_rates: CloseRateData[] }>(
      "/analytics/stages/",
      { token, orgId }
    ),

  getPipelines: (token: string, orgId: string) =>
    api.get<PipelineTemplate[]>('/pipelines/', { token, orgId }),

  createPipeline: (token: string, orgId: string, data: Partial<PipelineTemplate>) =>
    api.post<PipelineTemplate>('/pipelines/', data, { token, orgId }),

  updatePipeline: (token: string, orgId: string, id: string, data: Partial<PipelineTemplate>) =>
    api.patch<PipelineTemplate>(`/pipelines/${id}/`, data, { token, orgId }),

  deletePipeline: (token: string, orgId: string, id: string) =>
    api.delete(`/pipelines/${id}/`, { token, orgId }),

  addStage: (token: string, orgId: string, pipelineId: string, data: Partial<PipelineStage>) =>
    api.post<PipelineStage>(`/pipelines/${pipelineId}/stages/`, data, { token, orgId }),

  updateStage: (token: string, orgId: string, pipelineId: string, stageId: string, data: Partial<PipelineStage>) =>
    api.patch<PipelineStage>(`/pipelines/${pipelineId}/stages/${stageId}/`, data, { token, orgId }),

  removeStage: (token: string, orgId: string, pipelineId: string, stageId: string) =>
    api.delete(`/pipelines/${pipelineId}/stages/${stageId}/`, { token, orgId }),

  getPipelineKanban: (token: string, orgId: string, pipelineId: string) =>
    api.get<Record<string, { stage: PipelineStage; count: number; total_amount: number; opportunities: Opportunity[] }>>(
      `/pipelines/${pipelineId}/kanban/`,
      { token, orgId }
    ),
};

export type WritingAction = 'improve' | 'professional' | 'informal' | 'summarize';

export const writingAssistantApi = {
  assist: (token: string, orgId: string, action: WritingAction, text: string, channel: 'email' | 'whatsapp' = 'email') =>
    api.post<{ result: string }>('/ai/writing/', { action, text, channel }, { token, orgId }),
};

export const aiApi = {
  scoreLead: (token: string, orgId: string, leadId: string) =>
    api.post("/ai/lead-score/", { lead_id: leadId }, { token, orgId }),

  predictChurn: (token: string, orgId: string, customerId: string) =>
    api.post("/ai/churn-predict/", { customer_id: customerId }, { token, orgId }),

  forecastRevenue: (token: string, orgId: string, period: string) =>
    api.post<{ forecasts: Array<{ period: string; forecasted_revenue: number; confidence: number }>; period_type: string }>(
      "/ai/forecast/",
      { period },
      { token, orgId }
    ),

  generateEmail: (token: string, orgId: string, type: string, context: Record<string, string>) =>
    api.post<{ subject: string; body: string; type: string }>("/ai/generate-email/", { type, context }, { token, orgId }),

  analyzeSentiment: (token: string, orgId: string, text: string) =>
    api.post<{ sentiment: string; score: number; confidence: number }>(
      "/ai/sentiment/",
      { text },
      { token, orgId }
    ),

  followUp: (token: string, orgId: string, data: Record<string, unknown>) =>
    api.post<{ recommended_action: string; best_channel: string; timing_days: number; urgency: string; personalized_message?: string }>(
      "/ai/follow-up/",
      data,
      { token, orgId }
    ),

  callBriefing: (token: string, orgId: string, leadId: string) =>
    api.post<{
      lead_name: string;
      company: string;
      context_summary: string;
      key_points: string[];
      talking_points: string[];
      potential_objections: { objection: string; response: string }[];
      suggested_next_step: string;
    }>("/ai/briefing/", { lead_id: leadId }, { token, orgId }),

  getUsage: (token: string, orgId: string) =>
    api.get<{
      credits_used: number;
      credits_limit: number;
      credits_remaining: number;
      usage_pct: number;
      period_start: string;
    }>("/ai/usage/", { token, orgId }),
};

export const cmsApi = {
  getAll: () =>
    api.get<Record<string, Record<string, unknown>>>('/content/'),

  getSection: (key: string) =>
    api.get<{ key: string; data: Record<string, unknown> }>(`/content/${key}/`),

  updateSection: (token: string, key: string, data: Record<string, unknown>, orgId?: string) =>
    api.request<{ key: string; data: Record<string, unknown> }>(`/content/${key}/`, {
      method: 'PATCH',
      body: JSON.stringify({ data }),
      token,
      orgId,
    }),
};

export interface Notification {
  id: string;
  title: string;
  message: string;
  notification_type: 'info' | 'success' | 'warning' | 'task' | 'deal' | 'lead';
  is_read: boolean;
  link: string;
  created_at: string;
}

export const notificationsApi = {
  getAll: (token: string, orgId: string) =>
    api.get<PaginatedResponse<Notification>>("/notifications/", { token, orgId }),

  markRead: (token: string, orgId: string, id: string) =>
    api.patch<Notification>(`/notifications/${id}/read/`, {}, { token, orgId }),

  markAllRead: (token: string, orgId: string) =>
    api.post<{ marked_read: number }>("/notifications/read-all/", {}, { token, orgId }),

  delete: (token: string, orgId: string, id: string) =>
    api.delete(`/notifications/${id}/`, { token, orgId }),
};

export interface Message {
  id: string;
  channel_type: string;
  channel_display: string;
  integration: string;
  direction: 'inbound' | 'outbound';
  from_address: string;
  to_address: string;
  subject: string;
  body_text: string;
  body_html: string;
  is_read: boolean;
  thread_id: string;
  received_at: string;
  created_at: string;
  metadata?: WhatsAppMessageMeta;
}

export interface WhatsAppMedia {
  id?: string;
  mime_type?: string;
  filename?: string;
  caption?: string;
  voice?: boolean;
  animated?: boolean;
  stored_path?: string;
}

export interface WhatsAppSharedContact {
  name: string;
  phones: { phone: string; wa_id?: string; type?: string }[];
  emails: string[];
  org?: string;
}

/** CRM record a WhatsApp number belongs to (resolved by the backend). */
export interface WhatsAppCrmRef {
  kind: "lead" | "customer";
  id: string;
  name: string;
  phone: string;
}

export interface WhatsAppMessageMeta {
  wa_id?: string;
  sender_name?: string;
  msg_type?: string;
  reply_to?: string;
  media?: WhatsAppMedia;
  contacts?: WhatsAppSharedContact[];
  location?: { latitude?: number; longitude?: number; name?: string; address?: string; url?: string };
  reaction?: { emoji: string; message_id: string };
}

export const integrationsApi = {
  getAll: (token: string, orgId: string) =>
    api.get<{ results: Integration[] }>('/integrations/', { token, orgId }),

  create: (token: string, orgId: string, data: { channel_type: string; name: string }) =>
    api.post<Integration>('/integrations/', data, { token, orgId }),

  connect: (token: string, orgId: string, id: string, config: Record<string, string>) =>
    api.post<Integration>(`/integrations/${id}/connect/`, { config }, { token, orgId }),

  disconnect: (token: string, orgId: string, id: string) =>
    api.post<Integration>(`/integrations/${id}/disconnect/`, {}, { token, orgId }),

  test: (token: string, orgId: string, id: string) =>
    api.post<{ status: string; message: string }>(`/integrations/${id}/test/`, {}, { token, orgId }),

  getLogs: (token: string, orgId: string, id: string) =>
    api.get<IntegrationLog[]>(`/integrations/${id}/logs/`, { token, orgId }),

  delete: (token: string, orgId: string, id: string) =>
    api.delete(`/integrations/${id}/`, { token, orgId }),
};

// ─── WhatsApp Templates ───────────────────────────────────────────────────────

export interface TemplateComponent {
  type: "HEADER" | "BODY" | "FOOTER" | "BUTTONS";
  format?: "TEXT";
  text?: string;
  buttons?: { type: "QUICK_REPLY" | "URL"; text: string; url?: string }[];
}

export interface WhatsAppTemplate {
  id: string;
  name: string;
  category: "MARKETING" | "UTILITY" | "AUTHENTICATION";
  language: string;
  status: "draft" | "pending" | "approved" | "rejected" | "paused";
  components: TemplateComponent[];
  meta_template_id: string;
  rejection_reason: string;
  submitted_at: string | null;
  created_at: string;
  updated_at: string;
}

export const whatsappTemplatesApi = {
  getWhatsAppTemplates: (token: string, orgId: string) =>
    api.get<{ results: WhatsAppTemplate[] }>("/whatsapp-templates/", { token, orgId }),

  createWhatsAppTemplate: (token: string, orgId: string, data: Partial<WhatsAppTemplate>) =>
    api.post<WhatsAppTemplate>("/whatsapp-templates/", data, { token, orgId }),

  updateWhatsAppTemplate: (token: string, orgId: string, id: string, data: Partial<WhatsAppTemplate>) =>
    api.patch<WhatsAppTemplate>(`/whatsapp-templates/${id}/`, data, { token, orgId }),

  deleteWhatsAppTemplate: (token: string, orgId: string, id: string) =>
    api.delete<void>(`/whatsapp-templates/${id}/`, { token, orgId }),

  syncWhatsAppTemplates: (token: string, orgId: string) =>
    api.post<{ updated: number; remote_templates: number }>("/whatsapp-templates/sync/", {}, { token, orgId }),

  submitWhatsAppTemplate: (token: string, orgId: string, id: string) =>
    api.post<WhatsAppTemplate>(`/whatsapp-templates/${id}/submit/`, undefined, { token, orgId }),
};

export const inboxApi = {
  getMessages: (token: string, orgId: string, params?: string) =>
    api.get<PaginatedResponse<Message>>(`/messages/${params ? `?${params}` : ''}`, { token, orgId }),

  getMessage: (token: string, orgId: string, id: string) =>
    api.get<Message>(`/messages/${id}/`, { token, orgId }),

  markRead: (token: string, orgId: string, id: string) =>
    api.patch<Message>(`/messages/${id}/read/`, {}, { token, orgId }),

  markAllRead: (token: string, orgId: string) =>
    api.post('/messages/mark-all-read/', {}, { token, orgId }),

  bulkMarkRead: (token: string, orgId: string, ids: string[]) =>
    api.post<{ updated: number }>('/messages/bulk-read/', { ids }, { token, orgId }),

  getWhatsAppContacts: (token: string, orgId: string) =>
    api.get<Record<string, WhatsAppCrmRef>>('/messages/whatsapp-contacts/', { token, orgId }),

  linkWhatsAppContact: (token: string, orgId: string, waId: string, kind: "lead" | "customer", id: string) =>
    api.post<WhatsAppCrmRef>('/messages/whatsapp-contacts/link/', { wa_id: waId, kind, id }, { token, orgId }),

  getUnreadCounts: (token: string, orgId: string) =>
    api.get<{ email: number; whatsapp: number; total: number }>('/messages/unread-counts/', { token, orgId }),

  getMessageMedia: (token: string, orgId: string, messageId: string) =>
    api.getBlob(`/messages/${messageId}/media/`, { token, orgId }),

  getWhatsAppMessages: (token: string, orgId: string) =>
    api.get<Message[]>('/messages/whatsapp/', { token, orgId }),

  fetchEmails: (token: string, orgId: string, integrationId: string, limit = 50) =>
    api.post<{ status: string; new_messages: number }>(
      `/integrations/${integrationId}/fetch/`,
      { limit },
      { token, orgId }
    ),

  replyMessage: (token: string, orgId: string, messageId: string, body: string) =>
    api.post<Message>(`/messages/${messageId}/reply/`, { body }, { token, orgId }),

  deleteMessage: (token: string, orgId: string, messageId: string) =>
    api.delete(`/messages/${messageId}/`, { token, orgId }),

  bulkDeleteMessages: (token: string, orgId: string, ids: string[]) =>
    api.post<{ deleted: number }>('/messages/bulk-delete/', { ids }, { token, orgId }),
};

export interface WebWidget {
  id: string;
  token: string;
  mode: "form" | "whatsapp" | "both";
  is_active: boolean;
  lead_count: number;
  config: {
    color?: string;
    title?: string;
    subtitle?: string;
    button_text?: string;
    success_message?: string;
    whatsapp_enabled?: boolean;
    whatsapp_number?: string;
    whatsapp_message?: string;
    contact_reasons?: string[];
  };
}

export const widgetApi = {
  get: (token: string, orgId: string) =>
    api.get<{ widget: WebWidget | null }>("/widget/manage/", { token, orgId }),

  save: (token: string, orgId: string, data: Partial<WebWidget>) =>
    api.post<{ widget: WebWidget }>("/widget/manage/", data, { token, orgId }),
};

// ── Voice Widget ──────────────────────────────────────────────────────────────

export interface VoiceKBSource {
  id:          string;
  source_type: "url" | "file";
  name:        string;
  char_count:  number;
  created_at:  string;
}

export interface VoiceKnowledgeBase {
  company_info:            string;
  products_services:       string;
  pricing:                 string;
  faqs:                    string;
  working_hours:           string;
  contact_info:            string;
  appointment_rules:       string;
  qualification_questions: string[];
  whatsapp_number:         string;
}

export interface VoiceWidget {
  id:                string;
  token:             string;
  name:              string;
  vapi_assistant_id: string;
  llm_model:         string;
  is_active:         boolean;
  lead_count:        number;
  active_leads:      number;
  call_count:        number;
  system_prompt:         string | null;
  has_vapi_private_key?: boolean;
  has_vapi_public_key?:  boolean;
  config: {
    agent_name?:       string;
    voice?:            string;
    color?:            string;
    greeting?:         string;
    farewell?:         string;
    avatar_url?:       string;
    escalation_mode?:  "whatsapp" | "transfer" | "both";
    transfer_number?:  string;
  };
  knowledge_base: VoiceKnowledgeBase | null;
}

export interface VoiceAgentSummary {
  id:                string;
  name:              string;
  token:             string;
  vapi_assistant_id: string;
  is_active:         boolean;
  lead_count:        number;
  active_leads:      number;
  call_count:        number;
  config: {
    agent_name?: string;
    color?:      string;
    avatar_url?: string;
    voice?:      string;
  };
}

export interface VoiceAgentPlan {
  slug:        string;
  name:        string;
  agent_limit: number;
}

export const voiceWidgetApi = {
  get: async (token: string, orgId: string, agentId?: string) => {
    const res = await api.get<{ widget: VoiceWidget | null; knowledge_base: VoiceKnowledgeBase | null }>(
      agentId ? `/voice-widget/manage/?agent_id=${agentId}` : "/voice-widget/manage/",
      { token, orgId },
    );
    // Nest knowledge_base inside widget so the component can access it as widget.knowledge_base
    if (res.widget) res.widget.knowledge_base = res.knowledge_base;
    return res;
  },

  save: (token: string, orgId: string, data: {
    widget?: Partial<Pick<VoiceWidget, "llm_model" | "is_active" | "config" | "name" | "system_prompt">>;
    knowledge_base?: Partial<VoiceKnowledgeBase>;
    vapi_private_key?: string;
    vapi_public_key?: string;
    agent_id?: string;
  }) =>
    api.post<{ widget: VoiceWidget; knowledge_base: VoiceKnowledgeBase | null; vapi_warning?: string }>("/voice-widget/manage/", data, { token, orgId }),

  listAgents: (token: string, orgId: string) =>
    api.get<{ agents: VoiceAgentSummary[]; plan: VoiceAgentPlan; agent_count: number }>(
      "/voice-widget/agents/",
      { token, orgId },
    ),

  createAgent: (token: string, orgId: string, name: string) =>
    api.post<{ agent: VoiceAgentSummary }>("/voice-widget/agents/", { name }, { token, orgId }),

  toggleActive: (token: string, orgId: string, agentId: string, isActive: boolean) =>
    api.post<{ widget: VoiceWidget }>("/voice-widget/manage/", {
      agent_id: agentId,
      widget: { is_active: isActive },
    }, { token, orgId }),

  deleteAgent: async (token: string, orgId: string, agentId: string) => {
    const apiUrl = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000/api/v1";
    const res = await fetch(`${apiUrl}/voice-widget/agents/${agentId}/`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Organization-ID": orgId,
      },
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error((err as { error?: string }).error || `Error ${res.status}`);
    }
    return res.json() as Promise<{ ok: boolean }>;
  },

  scrapeUrl: (token: string, orgId: string, url: string, agentId?: string) =>
    api.post<{ knowledge_base: VoiceKnowledgeBase; char_count: number; source_url: string; source: VoiceKBSource | null }>(
      "/voice-widget/scrape-url/",
      { url, ...(agentId ? { agent_id: agentId } : {}) },
      { token, orgId },
    ),

  importFile: async (token: string, orgId: string, file: File, agentId?: string) => {
    const apiUrl = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000/api/v1";
    const form = new FormData();
    form.append("file", file);
    if (agentId) form.append("agent_id", agentId);
    const res = await fetch(`${apiUrl}/voice-widget/import-file/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Organization-ID": orgId,
      },
      body: form,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error((err as { error?: string }).error || `Error ${res.status}`);
    }
    return res.json() as Promise<{ knowledge_base: VoiceKnowledgeBase; char_count: number; filename: string; source: VoiceKBSource | null }>;
  },

  listKbSources: (token: string, orgId: string, agentId?: string) =>
    api.get<{ sources: VoiceKBSource[]; limit: number | null; count: number }>(
      agentId ? `/voice-widget/kb-sources/?agent_id=${agentId}` : "/voice-widget/kb-sources/",
      { token, orgId },
    ),

  deleteKbSource: async (token: string, orgId: string, sourceId: string) => {
    const apiUrl = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000/api/v1";
    const res = await fetch(`${apiUrl}/voice-widget/kb-sources/${sourceId}/`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Organization-ID": orgId,
      },
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error((err as { error?: string }).error || `Error ${res.status}`);
    }
    return res.json() as Promise<{ ok: boolean }>;
  },

  resetAssistant: (token: string, orgId: string, agentId?: string) =>
    api.post<{ ok: boolean; cleared: boolean }>(
      "/voice-widget/reset-assistant/",
      agentId ? { agent_id: agentId } : {},
      { token, orgId },
    ),

  syncAssistant: (token: string, orgId: string, agentId?: string) =>
    api.post<{ ok: boolean; assistant_id: string }>(
      "/voice-widget/sync-assistant/",
      agentId ? { agent_id: agentId } : {},
      { token, orgId },
    ),

  uploadAvatar: async (token: string, orgId: string, file: File) => {
    const apiUrl = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000/api/v1";
    const form = new FormData();
    form.append("avatar", file);
    const res = await fetch(`${apiUrl}/voice-widget/upload-avatar/`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "X-Organization-ID": orgId,
      },
      body: form,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error((err as { error?: string }).error || `Error ${res.status}`);
    }
    return res.json() as Promise<{ avatar_url: string }>;
  },
};

export interface AutomationRule {
  id: string;
  name: string;
  description: string;
  trigger_type: string;
  trigger_type_display: string;
  action_type: string;
  action_type_display: string;
  action_config: Record<string, unknown>;
  is_active: boolean;
  run_count: number;
  last_run_at: string | null;
  created_at: string;
}

// ─── Lead assignment types ────────────────────────────────────────────────────

export type LeadFieldSchema = {
  key: string;
  label: string;
  type: "text" | "number" | "select";
  options?: string[];
};

export type SegmentCondition = {
  field: string;
  op: "eq" | "neq" | "contains" | "starts_with" | "gte" | "lte";
  value: string;
};

export type AssignmentSegment = {
  conditions: SegmentCondition[];
  logic: "AND" | "OR";
  user_id: string;
};

// ─── Organization API (alias — used for settings PATCH) ──────────────────────
export const organizationApi = {
  update: (token: string, orgId: string, data: Partial<Organization>) =>
    api.patch<Organization>(`/organizations/${orgId}/`, data, { token, orgId }),

  getMembers: (token: string, orgId: string) =>
    api.get<MembershipDetail[]>(`/organizations/${orgId}/members/`, { token, orgId }),
};

export const csvApi = {
  importLeads: (token: string, orgId: string, file: File) => {
    const fd = new FormData(); fd.append("file", file);
    return api.upload<{ imported: number; whatsapp_consent?: number }>("/leads/import/", fd, { token, orgId });
  },
  exportLeads: (token: string, orgId: string) =>
    api.download("/leads/export/", "leads.csv", { token, orgId }),

  importCustomers: (token: string, orgId: string, file: File) => {
    const fd = new FormData(); fd.append("file", file);
    return api.upload<{ imported: number; whatsapp_consent?: number }>("/customers/import/", fd, { token, orgId });
  },
  exportCustomers: (token: string, orgId: string) =>
    api.download("/customers/export/", "customers.csv", { token, orgId }),

  exportOpportunities: (token: string, orgId: string) =>
    api.download("/opportunities/export/", "opportunities.csv", { token, orgId }),
};

export interface Subscription {
  id: string;
  plan: "basico" | "pro" | "equipo" | "enterprise";
  status: "trialing" | "active" | "past_due" | "canceled" | "incomplete";
  is_active: boolean;
  trial_ends_at: string | null;
  current_period_start: string | null;
  current_period_end: string | null;
  canceled_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface ApiPlan {
  id: number;
  slug: string;
  name: string;
  tagline: string;
  price_monthly: string;
  price_annual: string;
  currency: string;
  price_display: string;
  cta_text: string;
  features: { text: string; included: boolean; highlight: boolean }[];
  has_trial: boolean;
  trial_days: number;
  is_popular: boolean;
  sort_order: number;
}

export const billingApi = {
  getSubscription: (token: string, orgId: string) =>
    api.get<Subscription>("/billing/subscription/", { token, orgId }),

  getPlans: () =>
    fetch(`${typeof window !== "undefined" ? (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8000/api/v1") : ""}/billing/plans/`)
      .then((r) => r.json() as Promise<ApiPlan[]>),

  createCheckout: (token: string, orgId: string, plan: string) =>
    api.post<{ checkout_url: string }>("/billing/checkout/", { plan }, { token, orgId }),
};

export const automationApi = {
  getAll: (token: string, orgId: string) =>
    api.get<PaginatedResponse<AutomationRule>>('/automations/', { token, orgId }),

  create: (token: string, orgId: string, data: Partial<AutomationRule>) =>
    api.post<AutomationRule>('/automations/', data, { token, orgId }),

  update: (token: string, orgId: string, id: string, data: Partial<AutomationRule>) =>
    api.patch<AutomationRule>(`/automations/${id}/`, data, { token, orgId }),

  toggle: (token: string, orgId: string, id: string) =>
    api.post<{ is_active: boolean }>(`/automations/${id}/toggle/`, {}, { token, orgId }),

  run: (token: string, orgId: string, id: string) =>
    api.post<{ status: string; message: string }>(`/automations/${id}/run/`, {}, { token, orgId }),

  delete: (token: string, orgId: string, id: string) =>
    api.delete(`/automations/${id}/`, { token, orgId }),
};

// ─── Embed Forms ──────────────────────────────────────────────────────────────

export interface EmbedFieldDef {
  key: string;
  label: string;
  field_type: "text" | "email" | "phone" | "textarea" | "select" | "checkbox";
  placeholder?: string;
  required?: boolean;
  lead_field?: string | null;
  options?: string[];
}

export interface EmbedFormStyle {
  primary_color?: string;
  bg_color?: string;
  border_radius?: string;
}

export interface EmbedForm {
  id: string;
  token: string;
  name: string;
  is_active: boolean;
  submit_count: number;
  fields: EmbedFieldDef[];
  style: EmbedFormStyle;
  success_message: string;
  redirect_url: string;
  embed_url: string;
  embed_code: string;
  created_at: string;
  updated_at: string;
}

export interface FormSubmission {
  id: string;
  data: Record<string, string>;
  ip_address: string | null;
  lead: string | null;
  created_at: string;
}

export interface EmbedFormsListResponse {
  results:    EmbedForm[];
  form_count: number;
  form_limit: number;
  plan:       string;
}

export const embedFormsApi = {
  list: (token: string, orgId: string) =>
    api.get<EmbedFormsListResponse>("/forms/", { token, orgId }),

  create: (token: string, orgId: string, data: Partial<EmbedForm>) =>
    api.post<EmbedForm>("/forms/", data, { token, orgId }),

  update: (token: string, orgId: string, id: string, data: Partial<EmbedForm>) =>
    api.patch<EmbedForm>(`/forms/${id}/`, data, { token, orgId }),

  delete: (token: string, orgId: string, id: string) =>
    api.delete(`/forms/${id}/`, { token, orgId }),

  getSubmissions: (token: string, orgId: string, id: string) =>
    api.get<{ results: FormSubmission[] }>(`/forms/${id}/submissions/`, { token, orgId }),
};

// ─── Email Campaigns ──────────────────────────────────────────────────────────

export type CampaignStatus        = "draft" | "sending" | "sent" | "error";
export type CampaignRecipientType = "all_contacts" | "all_leads" | "all_customers";

export interface EmailCampaign {
  id:                     string;
  name:                   string;
  subject:                string;
  preview_text:           string;
  from_name:              string;
  from_email:             string;
  html_content:           string;
  status:                 CampaignStatus;
  status_display:         string;
  recipient_type:         CampaignRecipientType;
  recipient_type_display: string;
  sent_at:                string | null;
  recipient_count:        number;
  error_message:          string;
  stat_delivered:         number;
  stat_opens:             number;
  stat_clicks:            number;
  stat_unsubscribes:      number;
  stat_bounces:           number;
  open_rate:              number;
  click_rate:             number;
  created_at:             string;
  updated_at:             string;
}

// ─── Voice Plans Admin ────────────────────────────────────────────────────────

export interface VoicePlanAdmin {
  id: number;
  slug: string;
  name: string;
  price_monthly: string;
  annual_price: number;
  agents: number;
  minutes_included: number;
  overage_per_minute: string;
  overage_display: string;
  features: string[];
  cta_text: string;
  is_popular: boolean;
  is_active: boolean;
  sort_order: number;
}

export interface VoiceFAQAdmin {
  id: number;
  question: string;
  answer: string;
  sort_order: number;
  is_active: boolean;
}

export interface VoiceStatAdmin {
  id: number;
  value: string;
  label: string;
  sort_order: number;
  is_active: boolean;
}

export interface VoiceSetupPlanAdmin {
  id: number;
  slug: string;
  name: string;
  tagline: string;
  price: string | null;
  days: string;
  features: { text: string; highlight: boolean }[];
  cta_text: string;
  is_popular: boolean;
  is_active: boolean;
  sort_order: number;
}

// Public voice plan type (subset — no is_active, used on landing/precios)
export interface VoicePlanPublic {
  id: number;
  slug: string;
  name: string;
  price_monthly: string;
  annual_price: number;
  agents: number;
  minutes_included: number;
  overage_per_minute: string;
  overage_display: string;
  features: string[];
  cta_text: string;
  is_popular: boolean;
  sort_order: number;
}

export const voicePlansPublicApi = {
  /** GET /voice/plans/ — no auth required */
  list: (): Promise<VoicePlanPublic[]> =>
    fetch(`${API_URL}/voice/plans/`).then((r) => r.json()),
};

export const voicePlansApi = {
  // Plans
  listPlans: (token: string, orgId: string) =>
    api.get<VoicePlanAdmin[]>("/voice/admin/plans/", { token, orgId }),
  createPlan: (token: string, orgId: string, data: Partial<VoicePlanAdmin>) =>
    api.post<VoicePlanAdmin>("/voice/admin/plans/", data, { token, orgId }),
  updatePlan: (token: string, orgId: string, id: number, data: Partial<VoicePlanAdmin>) =>
    api.patch<VoicePlanAdmin>(`/voice/admin/plans/${id}/`, data, { token, orgId }),
  deletePlan: (token: string, orgId: string, id: number) =>
    api.delete(`/voice/admin/plans/${id}/`, { token, orgId }),

  // FAQs
  listFaqs: (token: string, orgId: string) =>
    api.get<VoiceFAQAdmin[]>("/voice/admin/faqs/", { token, orgId }),
  createFaq: (token: string, orgId: string, data: Partial<VoiceFAQAdmin>) =>
    api.post<VoiceFAQAdmin>("/voice/admin/faqs/", data, { token, orgId }),
  updateFaq: (token: string, orgId: string, id: number, data: Partial<VoiceFAQAdmin>) =>
    api.patch<VoiceFAQAdmin>(`/voice/admin/faqs/${id}/`, data, { token, orgId }),
  deleteFaq: (token: string, orgId: string, id: number) =>
    api.delete(`/voice/admin/faqs/${id}/`, { token, orgId }),

  // Stats
  listStats: (token: string, orgId: string) =>
    api.get<VoiceStatAdmin[]>("/voice/admin/stats/", { token, orgId }),
  createStat: (token: string, orgId: string, data: Partial<VoiceStatAdmin>) =>
    api.post<VoiceStatAdmin>("/voice/admin/stats/", data, { token, orgId }),
  updateStat: (token: string, orgId: string, id: number, data: Partial<VoiceStatAdmin>) =>
    api.patch<VoiceStatAdmin>(`/voice/admin/stats/${id}/`, data, { token, orgId }),
  deleteStat: (token: string, orgId: string, id: number) =>
    api.delete(`/voice/admin/stats/${id}/`, { token, orgId }),

  // Setup Plans
  listSetupPlans: (token: string, orgId: string) =>
    api.get<VoiceSetupPlanAdmin[]>("/voice/admin/setup-plans/", { token, orgId }),
  createSetupPlan: (token: string, orgId: string, data: Partial<VoiceSetupPlanAdmin>) =>
    api.post<VoiceSetupPlanAdmin>("/voice/admin/setup-plans/", data, { token, orgId }),
  updateSetupPlan: (token: string, orgId: string, id: number, data: Partial<VoiceSetupPlanAdmin>) =>
    api.patch<VoiceSetupPlanAdmin>(`/voice/admin/setup-plans/${id}/`, data, { token, orgId }),
  deleteSetupPlan: (token: string, orgId: string, id: number) =>
    api.delete(`/voice/admin/setup-plans/${id}/`, { token, orgId }),
};

export const campaignsApi = {
  list: (token: string, orgId: string) =>
    api.get<PaginatedResponse<EmailCampaign>>("/campaigns/", { token, orgId }),

  create: (token: string, orgId: string, data: Partial<EmailCampaign>) =>
    api.post<EmailCampaign>("/campaigns/", data, { token, orgId }),

  update: (token: string, orgId: string, id: string, data: Partial<EmailCampaign>) =>
    api.patch<EmailCampaign>(`/campaigns/${id}/`, data, { token, orgId }),

  delete: (token: string, orgId: string, id: string) =>
    api.delete(`/campaigns/${id}/`, { token, orgId }),

  send: (token: string, orgId: string, id: string) =>
    api.post<EmailCampaign>(`/campaigns/${id}/send/`, undefined, { token, orgId }),

  syncStats: (token: string, orgId: string, id: string) =>
    api.post<EmailCampaign>(`/campaigns/${id}/sync_stats/`, undefined, { token, orgId }),
};

// ─── Google Drive ─────────────────────────────────────────────────────────────

export interface DriveFile {
  id: string;
  name: string;
  mimeType: string;
  webViewLink: string;
  iconLink: string;
  modifiedTime: string;
}

export interface DriveDocument {
  id: number;
  drive_file_id: string;
  name: string;
  mime_type: string;
  web_view_link: string;
  icon_link: string;
  entity_type: "lead" | "customer" | "opportunity";
  entity_id: string;
  created_at: string;
}

export const driveApi = {
  getAuthUrl: (token: string, orgId: string) =>
    api.get<{ auth_url: string }>("/drive/auth-url/", { token, orgId }),

  getStatus: (token: string, orgId: string) =>
    api.get<{ connected: boolean; connected_at: string | null }>("/drive/status/", { token, orgId }),

  disconnect: (token: string, orgId: string) =>
    api.delete<{ disconnected: boolean }>("/drive/status/", { token, orgId }),

  searchFiles: (token: string, orgId: string, q: string) =>
    api.get<{ files: DriveFile[] }>(`/drive/search/?q=${encodeURIComponent(q)}`, { token, orgId }),

  getDocuments: (token: string, orgId: string, entityType: string, entityId: string) =>
    api.get<{ documents: DriveDocument[] }>(
      `/drive/documents/?entity_type=${entityType}&entity_id=${encodeURIComponent(entityId)}`,
      { token, orgId }
    ),

  linkDocument: (token: string, orgId: string, payload: {
    entity_type: string;
    entity_id: string;
    drive_file_id: string;
    name: string;
    mime_type?: string;
    web_view_link?: string;
    icon_link?: string;
  }) =>
    api.post<{ document: DriveDocument; created: boolean }>("/drive/documents/", payload, { token, orgId }),

  deleteDocument: (token: string, orgId: string, docId: number) =>
    api.delete<{ deleted: boolean }>(`/drive/documents/${docId}/`, { token, orgId }),
};

// ─── Admin (staff-only) ───────────────────────────────────────────────────────

export interface AdminUserOrg {
  id: string;
  name: string;
  plan: string;
  slug: string;
  is_active: boolean;
  role: string;
  joined_at: string;
  membership_id: string;
}

export interface AdminUser {
  id: string;
  email: string;
  first_name: string;
  last_name: string;
  full_name: string;
  phone?: string;
  avatar?: string;
  created_at: string;
  is_staff: boolean;
  is_active: boolean;
  organization: AdminUserOrg | null;
}

export const adminApi = {
  listUsers: (
    token: string,
    orgId: string,
    params?: { search?: string; plan?: string; status?: string }
  ) => {
    const qs = new URLSearchParams();
    if (params?.search) qs.set("search", params.search);
    if (params?.plan)   qs.set("plan",   params.plan);
    if (params?.status) qs.set("status", params.status);
    const query = qs.toString();
    return api.get<{ count: number; results: AdminUser[] }>(
      `/admin/users/${query ? `?${query}` : ""}`,
      { token, orgId }
    );
  },

  createUser: (token: string, orgId: string, data: {
    email: string; first_name: string; last_name: string;
    phone?: string; password?: string; is_staff?: boolean; is_active?: boolean;
    org_id?: string; role?: string;
  }) => api.post<AdminUser>("/admin/users/", data, { token, orgId }),

  updateUser: (token: string, orgId: string, userId: string, data: Partial<Pick<AdminUser, "is_active" | "is_staff" | "first_name" | "last_name" | "phone">> & { org_id?: string; role?: string }) =>
    api.patch<AdminUser>(`/admin/users/${userId}/`, data, { token, orgId }),

  deleteUser: (token: string, orgId: string, userId: string) =>
    api.delete(`/admin/users/${userId}/`, { token, orgId }),

  listAdminOrgs: (token: string, orgId: string) =>
    api.get<{ id: string; name: string; plan: string; slug: string }[]>("/admin/organizations/", { token, orgId }),

  updateOrgPlan: (token: string, orgId: string, targetOrgId: string, data: { plan: string; status?: string }) =>
    api.patch<{ id: string; name: string; plan: string }>(`/admin/organizations/${targetOrgId}/`, data, { token, orgId }),
};

// ─── Calendar ─────────────────────────────────────────────────────────────────

export type CalendarEventType   = "meeting" | "call" | "follow_up" | "task";
export type CalendarEventStatus = "confirmed" | "pending_confirmation" | "cancelled";

export interface CalendarEvent {
  id:           string;
  title:        string;
  description:  string;
  event_type:   CalendarEventType;
  status:       CalendarEventStatus;
  start_time:   string;
  end_time:     string;
  location:     string;
  related_type: string;
  related_id:   string | null;
  is_all_day:   boolean;
  user:         string;
  created_at:   string;
  updated_at:   string;
}

export const calendarApi = {
  list: (token: string, orgId: string, start?: string, end?: string) => {
    const qs = new URLSearchParams();
    if (start) qs.set("start", start);
    if (end)   qs.set("end",   end);
    const q = qs.toString();
    return api.get<PaginatedResponse<CalendarEvent>>(`/calendar/${q ? `?${q}` : ""}`, { token, orgId });
  },

  create: (token: string, orgId: string, data: Partial<CalendarEvent>) =>
    api.post<CalendarEvent>("/calendar/", data, { token, orgId }),

  update: (token: string, orgId: string, id: string, data: Partial<CalendarEvent>) =>
    api.patch<CalendarEvent>(`/calendar/${id}/`, data, { token, orgId }),

  delete: (token: string, orgId: string, id: string) =>
    api.delete(`/calendar/${id}/`, { token, orgId }),
};

// ─── Voice Call Records ───────────────────────────────────────────────────────

export interface VoiceCallStructuredOutput {
  lead_name:           string | null;
  qualification_score: number | null;
  is_interested:       boolean | null;
  intent:              string | null;
  summary_es:          string | null;
  follow_up_action:    string | null;
  budget_mentioned:    string | null;
  timeline:            string | null;
  objections:          string | null;
}

export interface VoiceCallRecord {
  id:               number;
  vapi_call_id:     string;
  agent_id:         string | null;
  agent_name:       string;
  caller_name:      string | null;
  caller_phone:     string | null;
  status:           string;
  duration_seconds: number | null;
  sentiment:        string | null;
  ended_at:         string | null;
  created_at:       string;
  lead_id:          string | null;
  transcript?:      string | null;
  summary?:         string | null;
  structured_output: VoiceCallStructuredOutput;
}

export interface VoiceCallsResponse {
  results:     VoiceCallRecord[];
  count:       number;
  page:        number;
  page_size:   number;
  total_pages: number;
}

export const voiceCallsApi = {
  /** GET /voice-widget/calls/ — paginated list for the org */
  list: (token: string, orgId: string, params?: { agentId?: string; page?: number }) => {
    const qs = new URLSearchParams();
    if (params?.agentId) qs.set("agent_id", params.agentId);
    if (params?.page)    qs.set("page", String(params.page));
    const suffix = qs.toString() ? `?${qs}` : "";
    return api.get<VoiceCallsResponse>(`/voice-widget/calls/${suffix}`, { token, orgId });
  },

  /** GET /voice-widget/calls/<id>/ — full detail with transcript */
  detail: (token: string, orgId: string, id: number) =>
    api.get<VoiceCallRecord>(`/voice-widget/calls/${id}/`, { token, orgId }),
};

// ─── Outbound Voice Calls ─────────────────────────────────────────────────────

export interface OutboundPhoneStatus {
  phone_number_id: string;
  phone_number: string;
  connected: boolean;
}

export const outboundApi = {
  /** GET /voice-widget/outbound/phone/ — estado del número conectado */
  getPhone: (token: string, orgId: string) =>
    api.get<OutboundPhoneStatus>("/voice-widget/outbound/phone/", { token, orgId }),

  /** POST /voice-widget/outbound/phone/ — conectar número Twilio vía carrier */
  connectPhone: (
    token: string,
    orgId: string,
    data: { phone_number: string; account_sid: string; auth_token: string; friendly_name?: string },
  ) => api.post<OutboundPhoneStatus>("/voice-widget/outbound/phone/", data, { token, orgId }),

  /** DELETE /voice-widget/outbound/phone/ — desconectar número */
  disconnectPhone: (token: string, orgId: string) =>
    api.delete<{ disconnected: boolean }>("/voice-widget/outbound/phone/", { token, orgId }),

  /** POST /voice-widget/outbound/call/ — iniciar llamada saliente a un lead */
  call: (token: string, orgId: string, leadId: string) =>
    api.post<{ call_id: string; status: string }>(
      "/voice-widget/outbound/call/",
      { lead_id: leadId },
      { token, orgId },
    ),
};

// ─── Teams ────────────────────────────────────────────────────────────────────

export type TeamRole = "leader" | "member";

export interface TeamMember_ {
  id:          number;
  user:        string;
  user_detail: User;
  role:        TeamRole;
  joined_at:   string;
}

export interface Team {
  id:           string;
  name:         string;
  description:  string;
  color:        string;
  memberships:  TeamMember_[];
  member_count: number;
  created_at:   string;
}

export interface TeamGoal_ {
  id:             number;
  team:           string;
  team_name:      string;
  year:           number;
  month:          number;
  target_revenue: number;
  target_deals:   number;
}

export const teamGoalApi = {
  get: (token: string, orgId: string, teamId: string, year: number, month: number) => {
    const qs = new URLSearchParams({ team_id: teamId, year: String(year), month: String(month) });
    return api.get<TeamGoal_ | null>(`/analytics/team-goal/?${qs}`, { token, orgId });
  },
  upsert: (token: string, orgId: string, data: { team_id: string; year: number; month: number; target_revenue: number; target_deals: number }) =>
    api.put<TeamGoal_>("/analytics/team-goal/", data, { token, orgId }),
};

// ── Shared Knowledge Base ─────────────────────────────────────────────────────

export interface KnowledgeBase {
  id:                      string;
  company_info:            string;
  products_services:       string;
  pricing:                 string;
  faqs:                    string;
  working_hours:           string;
  contact_info:            string;
  appointment_rules:       string;
  qualification_questions: string[];
  whatsapp_number:         string;
}

export interface KBSource {
  id:          string;
  source_type: "url" | "file";
  name:        string;
  char_count:  number;
  created_at:  string;
}

export const kbApi = {
  get: (token: string, orgId: string) =>
    api.get<{ knowledge_base: KnowledgeBase; source_count: number; source_limit: number }>(
      "/kb/manage/", { token, orgId },
    ),

  save: (token: string, orgId: string, data: Partial<KnowledgeBase>) =>
    api.post<{ knowledge_base: KnowledgeBase }>("/kb/manage/", data, { token, orgId }),

  scrapeUrl: (token: string, orgId: string, url: string) =>
    api.post<{ knowledge_base: Partial<KnowledgeBase>; char_count: number; source: KBSource }>(
      "/kb/scrape-url/", { url }, { token, orgId },
    ),

  importFile: async (token: string, orgId: string, file: File) => {
    const apiUrl = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000/api/v1";
    const form = new FormData();
    form.append("file", file);
    const res = await fetch(`${apiUrl}/kb/import-file/`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "X-Organization-ID": orgId },
      body: form,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error((err as { error?: string }).error || `Error ${res.status}`);
    }
    return res.json() as Promise<{ knowledge_base: Partial<KnowledgeBase>; char_count: number; filename: string; source: KBSource }>;
  },

  listSources: (token: string, orgId: string) =>
    api.get<{ sources: KBSource[]; limit: number; count: number }>("/kb/sources/", { token, orgId }),

  deleteSource: async (token: string, orgId: string, sourceId: string) => {
    const apiUrl = process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000/api/v1";
    const res = await fetch(`${apiUrl}/kb/sources/${sourceId}/`, {
      method: "DELETE",
      headers: { Authorization: `Bearer ${token}`, "X-Organization-ID": orgId },
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error((err as { error?: string }).error || `Error ${res.status}`);
    }
    return res.json() as Promise<{ ok: boolean }>;
  },
};

// ─── Chatbot RAG ─────────────────────────────────────────────────────────────

export interface ChatbotEmbedStatus_ {
  total_chunks:    number;
  embedded_chunks: number;
  ready:           boolean;
}

export interface ChatbotWidget {
  id:              string;
  token:           string;
  name:            string;
  is_active:       boolean;
  llm_model:       string;
  system_prompt:   string;
  welcome_message: string;
  message_count:   number;
  session_count:   number;
  leads_count:     number;
  config:          Record<string, unknown>;
  embed_status:    ChatbotEmbedStatus_ | null;
}

export interface ChatLeadInfo {
  id:     string;
  ref_id: string;
  name:   string;
  phone:  string;
  email:  string;
}

export interface ChatSession_ {
  id:             string;
  started_at:     string;
  message_count:  number;
  first_message:  string;
  lead:           ChatLeadInfo | null;
  intent_level:   string;
  intent_topics:  string[];
  intent_summary: string;
  capture_state:  string;
}

export interface ChatMessage_ {
  role:       "user" | "assistant";
  content:    string;
  created_at: string;
}

export interface ChatSessionDetail extends ChatSession_ {
  messages: ChatMessage_[];
}

export const chatbotApi = {
  get: (token: string, orgId: string) =>
    api.get<{ widget: ChatbotWidget | null }>("/chatbot/manage/", { token, orgId }),

  save: (token: string, orgId: string, data: Partial<ChatbotWidget>) =>
    api.post<{ widget: ChatbotWidget }>("/chatbot/manage/", data, { token, orgId }),

  triggerEmbed: (token: string, orgId: string) =>
    api.post<{ ok: boolean; kb_id: string }>("/chatbot/embed/", {}, { token, orgId }),

  listSessions: (
    token: string,
    orgId: string,
    page = 1,
    pageSize = 20,
    filters?: { hasLead?: "true" | "false"; intentLevel?: "high" | "medium" | "low" },
  ) => {
    const params = new URLSearchParams({ page: String(page), page_size: String(pageSize) });
    if (filters?.hasLead)     params.set("has_lead",      filters.hasLead);
    if (filters?.intentLevel) params.set("intent_level",  filters.intentLevel);
    return api.get<{ sessions: ChatSession_[]; count: number; page: number; page_size: number; total_pages: number }>(
      `/chatbot/sessions/?${params}`, { token, orgId },
    );
  },

  getSession: (token: string, orgId: string, sessionId: string) =>
    api.get<ChatSessionDetail>(`/chatbot/sessions/${sessionId}/`, { token, orgId }),
};

export const teamsApi = {
  list: (token: string, orgId: string) =>
    api.get<Team[]>("/teams/", { token, orgId }),

  create: (token: string, orgId: string, data: Pick<Team, "name" | "description" | "color">) =>
    api.post<Team>("/teams/", data, { token, orgId }),

  update: (token: string, orgId: string, id: string, data: Partial<Pick<Team, "name" | "description" | "color">>) =>
    api.patch<Team>(`/teams/${id}/`, data, { token, orgId }),

  delete: (token: string, orgId: string, id: string) =>
    api.delete(`/teams/${id}/`, { token, orgId }),

  addMember: (token: string, orgId: string, teamId: string, userId: string, role: TeamRole = "member") =>
    api.post<TeamMember_>(`/teams/${teamId}/members/`, { user_id: userId, role }, { token, orgId }),

  removeMember: (token: string, orgId: string, teamId: string, userId: string) =>
    api.delete(`/teams/${teamId}/members/${userId}/`, { token, orgId }),
};

// ─── Scheduling Types ─────────────────────────────────────────────────────────

export type EventTypeColor = "slate" | "blue" | "green" | "orange" | "red"

export interface EventType {
  id: string
  title: string
  slug: string
  description: string
  duration_minutes: number
  buffer_minutes: number
  color: EventTypeColor
  location: string
  instructions: string
  requires_confirmation: boolean
  min_notice_hours: number
  max_notice_days: number
  is_active: boolean
  user: string
  user_name: string
  bookings_count: number
  created_at: string
  updated_at: string
}

export interface AvailabilitySlot {
  id: string
  day_of_week: number
  day_label: string
  start_time: string  // "HH:MM:SS"
  end_time: string    // "HH:MM:SS"
  is_active: boolean
}

export type BookingStatus = "pending" | "confirmed" | "cancelled" | "completed"

export interface Booking {
  id: string
  event_type: string
  event_type_title: string
  event_type_duration: number
  event_type_color: EventTypeColor
  booker_name: string
  booker_email: string
  booker_phone: string
  booker_notes: string
  start_time: string
  end_time: string
  status: BookingStatus
  cancellation_reason: string
  calendar_event: string | null
  created_at: string
  updated_at: string
}

export interface PublicEventType {
  id: string
  title: string
  slug: string
  description: string
  duration_minutes: number
  color: EventTypeColor
  location: string
  instructions: string
  requires_confirmation: boolean
  host_name: string
}

export interface TimeSlot {
  start: string  // ISO datetime
  end: string    // ISO datetime
}

export const schedulingApi = {
  // Event Types
  listEventTypes: async (token: string, orgId: string): Promise<EventType[]> => {
    const res = await api.get<PaginatedResponse<EventType>>("/scheduling/event-types/?page_size=200", { token, orgId })
    return res.results
  },
  createEventType: (token: string, orgId: string, data: Partial<EventType>) =>
    api.post<EventType>("/scheduling/event-types/", data, { token, orgId }),
  updateEventType: (token: string, orgId: string, id: string, data: Partial<EventType>) =>
    api.patch<EventType>(`/scheduling/event-types/${id}/`, data, { token, orgId }),
  deleteEventType: (token: string, orgId: string, id: string) =>
    api.delete(`/scheduling/event-types/${id}/`, { token, orgId }),

  // Availability
  listAvailability: async (token: string, orgId: string): Promise<AvailabilitySlot[]> => {
    const res = await api.get<PaginatedResponse<AvailabilitySlot>>("/scheduling/availability/?page_size=200", { token, orgId })
    return res.results
  },
  bulkUpdateAvailability: (token: string, orgId: string, slots: Partial<AvailabilitySlot>[]) =>
    api.post<AvailabilitySlot[]>("/scheduling/availability/bulk-update/", { slots }, { token, orgId }),

  // Bookings
  listBookings: async (token: string, orgId: string, params?: { status?: string; start?: string; end?: string }): Promise<Booking[]> => {
    const base = new URLSearchParams({ page_size: "200", ...(params as Record<string, string>) }).toString()
    const res = await api.get<PaginatedResponse<Booking>>(`/scheduling/bookings/?${base}`, { token, orgId })
    return res.results
  },
  confirmBooking: (token: string, orgId: string, id: string) =>
    api.post(`/scheduling/bookings/${id}/confirm/`, {}, { token, orgId }),
  cancelBooking: (token: string, orgId: string, id: string, reason?: string) =>
    api.post(`/scheduling/bookings/${id}/cancel/`, { reason }, { token, orgId }),
  updateBooking: (token: string, orgId: string, id: string, data: Partial<Booking>) =>
    api.patch<Booking>(`/scheduling/bookings/${id}/`, data, { token, orgId }),
  deleteBooking: (token: string, orgId: string, id: string) =>
    api.delete(`/scheduling/bookings/${id}/`, { token, orgId }),
}

export const publicBookingApi = {
  getOrgSchedule: (orgSlug: string) =>
    fetch(`${process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000/api/v1"}/booking/${orgSlug}/`).then(r => r.json()),
  getEventTypeSlots: (orgSlug: string, eventSlug: string, date?: string) => {
    const url = `${process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000/api/v1"}/booking/${orgSlug}/${eventSlug}/${date ? `?date=${date}` : ""}`
    return fetch(url).then(r => r.json())
  },
  createBooking: (orgSlug: string, eventSlug: string, data: {
    booker_name: string; booker_email: string; booker_phone?: string;
    booker_notes?: string; start_time: string
  }) =>
    fetch(`${process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000/api/v1"}/booking/${orgSlug}/${eventSlug}/book/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    }).then(r => r.json()),
  getBooking: (bookingId: string) =>
    fetch(`${process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000/api/v1"}/booking/verify/${bookingId}/`).then(r => r.json()),
  confirmBooking: (bookingId: string) =>
    fetch(`${process.env.NEXT_PUBLIC_API_URL || "http://localhost:8000/api/v1"}/booking/verify/${bookingId}/`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    }).then(r => r.json()),
}
