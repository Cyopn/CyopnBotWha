import { HttpClient, HttpParams } from "@angular/common/http";
import { Injectable, inject } from "@angular/core";
import { lastValueFrom } from "rxjs";

export interface AdminData {
  csrfToken: string;
  config: {
    authorizationMode: "blacklist" | "whitelist";
    blacklistGroups: string[];
    blacklistUsers: string[];
    commands: Record<string, boolean>;
  };
  groups: Record<string, any>;
  users: Record<string, any>;
  groupSettings: Record<string, Record<string, boolean>>;
  metrics: {
    messages: Record<string, { total?: number; groups?: number; direct?: number }>;
    commands: Record<string, Record<string, { total?: number }>>;
  };
  metricsFilter: { from: string; to: string; groupId: string; command: string };
  commands: Array<{ name: string; alias: string[]; description: string }>;
  errors: Array<Record<string, any>>;
  suggestions: Array<Record<string, any>>;
  audit: Array<Record<string, any>>;
  operationalStatus: Record<string, any>;
  subbotSessions: Array<{
    id: string;
    ownerPhone: string;
    enabled: boolean;
    authorized: boolean;
    status: string;
    prefix: string;
    connectedAt?: string;
    lastError?: string | null;
    commands: Record<string, boolean>;
  }>;
  subbotConfig: { enabled: boolean; maxSessions: number };
}

@Injectable({ providedIn: "root" })
export class AdminApiService {
  private readonly http = inject(HttpClient);
  private csrfToken = "";

  async load(filters: Record<string, string> = {}): Promise<AdminData> {
    let params = new HttpParams();
    for (const [key, value] of Object.entries(filters)) {
      if (value) params = params.set(key, value);
    }
    const data = await lastValueFrom(
      this.http.get<AdminData>("/api/admin/bootstrap", { params }),
    );
    this.csrfToken = data.csrfToken;
    return data;
  }

  async access(action: string, fields: Record<string, string>): Promise<{ notice?: string }> {
    return lastValueFrom(
      this.http.post<{ notice?: string }>("/api/admin/access", {
        ...fields,
        action,
        csrfToken: this.csrfToken,
      }),
    );
  }

  async command(name: string, enabled: boolean): Promise<void> {
    await lastValueFrom(
      this.http.post("/api/admin/commands", {
        command: name,
        enabled,
        csrfToken: this.csrfToken,
      }),
    );
  }

  async updateSubbotConfig(config: { enabled: boolean; maxSessions: number }): Promise<void> {
    await lastValueFrom(
      this.http.put("/api/admin/subbots/config", {
        ...config,
        csrfToken: this.csrfToken,
      }),
    );
  }

  async subbotAction(sessionId: string, action: "enable" | "stop" | "restart" | "remove" | "authorize" | "revoke"): Promise<{ pairingCode?: string }> {
    return lastValueFrom(
      this.http.post<{ pairingCode?: string }>(`/api/admin/subbots/${encodeURIComponent(sessionId)}/${action}`, {
        csrfToken: this.csrfToken,
      }),
    );
  }

  async setSubbotCommand(sessionId: string, command: string, enabled: boolean): Promise<void> {
    await lastValueFrom(
      this.http.post(
        `/api/admin/subbots/${encodeURIComponent(sessionId)}/commands/${encodeURIComponent(command)}`,
        { enabled, csrfToken: this.csrfToken },
      ),
    );
  }

  async restore(backup: unknown): Promise<{ restored: { groups: number; users: number } }> {
    return lastValueFrom(
      this.http.post<{ restored: { groups: number; users: number } }>("/api/admin/restore", {
        backup,
        csrfToken: this.csrfToken,
      }),
    );
  }

  async downloadBackup(): Promise<Blob> {
    return lastValueFrom(this.http.get("/admin/backup", { responseType: "blob" }));
  }
}
