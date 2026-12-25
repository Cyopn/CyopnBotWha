import { HttpClient } from "@angular/common/http";
import { Injectable, inject } from "@angular/core";
import { lastValueFrom } from "rxjs";

export interface GroupFeatureSettings {
  welcomeEnabled: boolean;
  welcomeMessage: string;
  goodbyeEnabled: boolean;
  goodbyeMessage: string;
  antiSpamEnabled: boolean;
  antiSpamLimit: number;
  antiSpamWindowSeconds: number;
  antiSpamAction: "warn" | "delete";
}

export interface ManagedGroup {
  id: string;
  name: string;
  settings: GroupFeatureSettings;
}

interface PortalResponse {
  csrfToken: string;
}

interface GroupBootstrapResponse extends PortalResponse {
  authenticated: boolean;
  phone?: string;
  groups: ManagedGroup[];
}

interface SaveSettingsResponse {
  notification: "sent" | "unchanged" | "failed";
}

@Injectable({ providedIn: "root" })
export class GroupAdminApiService {
  private readonly http = inject(HttpClient);
  private csrfToken = "";

  async initializeCsrf(): Promise<void> {
    const result = await lastValueFrom(
      this.http.get<PortalResponse>("/api/group-admin/csrf"),
    );
    this.csrfToken = result.csrfToken;
  }

  async requestCode(phone: string): Promise<string> {
    const result = await lastValueFrom(
      this.http.post<{ message: string }>("/api/group-admin/request-code", {
        phone,
        csrfToken: this.csrfToken,
      }),
    );
    return result.message;
  }

  async verifyCode(phone: string, code: string): Promise<void> {
    const result = await lastValueFrom(
      this.http.post<PortalResponse>("/api/group-admin/verify-code", {
        phone,
        code,
        csrfToken: this.csrfToken,
      }),
    );
    this.csrfToken = result.csrfToken;
  }

  async loadGroups(): Promise<GroupBootstrapResponse> {
    const result = await lastValueFrom(
      this.http.get<GroupBootstrapResponse>(
        "/api/group-admin/bootstrap",
      ),
    );
    this.csrfToken = result.csrfToken;
    return result;
  }

  async saveSettings(groupId: string, settings: GroupFeatureSettings): Promise<SaveSettingsResponse> {
    return lastValueFrom(
      this.http.put<SaveSettingsResponse>(`/api/group-admin/groups/${encodeURIComponent(groupId)}/settings`, {
          settings,
          csrfToken: this.csrfToken,
        }),
    );
  }

  async logout(): Promise<void> {
    await lastValueFrom(
      this.http.post("/api/group-admin/logout", { csrfToken: this.csrfToken }),
    );
    this.csrfToken = "";
  }
}
