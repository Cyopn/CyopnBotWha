import { HttpClient } from "@angular/common/http";
import { Injectable, inject } from "@angular/core";
import { lastValueFrom } from "rxjs";

export interface SubbotSession {
  id: string;
  ownerPhone: string;
  enabled: boolean;
  authorized: boolean;
  status: string;
  prefix: string;
  connectedAt?: string;
  lastError?: string | null;
  commands: Record<string, boolean>;
}

export interface SubbotCommand {
  name: string;
  alias: string[];
  description: string;
}

interface PortalResponse {
  csrfToken: string;
}

export interface SubbotBootstrap extends PortalResponse {
  authenticated: boolean;
  phone?: string;
  sessions: SubbotSession[];
  canCreate: boolean;
  commands: SubbotCommand[];
}

@Injectable({ providedIn: "root" })
export class SubbotAdminApiService {
  private readonly http = inject(HttpClient);
  private csrfToken = "";

  async initializeCsrf(): Promise<void> {
    const result = await lastValueFrom(
      this.http.get<PortalResponse>("/api/subbot-admin/csrf"),
    );
    this.csrfToken = result.csrfToken;
  }

  async requestCode(phone: string): Promise<string> {
    const result = await lastValueFrom(
      this.http.post<{ message: string }>("/api/subbot-admin/request-code", {
        phone,
        csrfToken: this.csrfToken,
      }),
    );
    return result.message;
  }

  async verifyCode(phone: string, code: string): Promise<void> {
    const result = await lastValueFrom(
      this.http.post<PortalResponse>("/api/subbot-admin/verify-code", {
        phone,
        code,
        csrfToken: this.csrfToken,
      }),
    );
    this.csrfToken = result.csrfToken;
  }

  async load(): Promise<SubbotBootstrap> {
    const result = await lastValueFrom(
      this.http.get<SubbotBootstrap>("/api/subbot-admin/bootstrap"),
    );
    this.csrfToken = result.csrfToken;
    return result;
  }

  async createSession(method: "code" | "qr"): Promise<{ session: SubbotSession; pairingCode: string; qrCode: string }> {
    return lastValueFrom(
      this.http.post<{ session: SubbotSession; pairingCode: string; qrCode: string }>("/api/subbot-admin/sessions", {
        method,
        csrfToken: this.csrfToken,
      }),
    );
  }

  async action(sessionId: string, action: "enable" | "stop" | "restart" | "remove", method: "code" | "qr"): Promise<{ pairingCode?: string; qrCode?: string }> {
    return lastValueFrom(
      this.http.post<{ pairingCode?: string; qrCode?: string }>(`/api/subbot-admin/sessions/${encodeURIComponent(sessionId)}/${action}`, {
        method,
        csrfToken: this.csrfToken,
      }),
    );
  }

  async saveSettings(sessionId: string, prefix: string): Promise<void> {
    await lastValueFrom(
      this.http.put(`/api/subbot-admin/sessions/${encodeURIComponent(sessionId)}/settings`, {
        prefix,
        csrfToken: this.csrfToken,
      }),
    );
  }

  async setCommand(sessionId: string, command: string, enabled: boolean): Promise<void> {
    await lastValueFrom(
      this.http.post(
        `/api/subbot-admin/sessions/${encodeURIComponent(sessionId)}/commands/${encodeURIComponent(command)}`,
        { enabled, csrfToken: this.csrfToken },
      ),
    );
  }

  async logout(): Promise<void> {
    await lastValueFrom(
      this.http.post("/api/subbot-admin/logout", { csrfToken: this.csrfToken }),
    );
    this.csrfToken = "";
  }
}
