import { CommonModule } from "@angular/common";
import { HttpErrorResponse } from "@angular/common/http";
import { ChangeDetectorRef, Component, OnDestroy, OnInit, inject } from "@angular/core";
import { FormsModule } from "@angular/forms";
import {
  SubbotAdminApiService,
  SubbotBootstrap,
  SubbotSession,
} from "./subbot-admin-api.service";

@Component({
  selector: "app-subbot-admin",
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: "./subbot-admin.component.html",
})
export class SubbotAdminComponent implements OnInit, OnDestroy {
  private readonly api = inject(SubbotAdminApiService);
  private readonly changeDetector = inject(ChangeDetectorRef);
  private refreshTimer?: ReturnType<typeof setInterval>;

  phone = "";
  code = "";
  step: "phone" | "code" = "phone";
  authenticated = false;
  canCreate = false;
  sessions: SubbotSession[] = [];
  commands: SubbotBootstrap["commands"] = [];
  loading = true;
  busy = false;
  error = "";
  notice = "";
  pairingCode = "";
  qrCode = "";
  linkMethod: "code" | "qr" = "code";
  prefixDraft = "";

  async ngOnInit(): Promise<void> {
    try {
      await this.api.initializeCsrf();
      const state = await this.api.load();
      this.applyBootstrap(state);
      if (state.authenticated) this.refreshTimer = setInterval(() => void this.refreshStatus(), 10000);
    } catch (error) {
      this.error = this.errorMessage(error);
    } finally {
      this.loading = false;
      this.changeDetector.markForCheck();
    }
  }

  ngOnDestroy(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
  }

  async requestCode(): Promise<void> {
    this.busy = true;
    this.error = "";
    try {
      this.notice = await this.api.requestCode(this.phone);
      this.step = "code";
    } catch (error) {
      this.error = this.errorMessage(error);
    } finally {
      this.busy = false;
      this.changeDetector.markForCheck();
    }
  }

  async verifyCode(): Promise<void> {
    this.busy = true;
    this.error = "";
    try {
      await this.api.verifyCode(this.phone, this.code);
      const state = await this.api.load();
      this.applyBootstrap(state);
      if (state.authenticated && !this.refreshTimer) this.refreshTimer = setInterval(() => void this.refreshStatus(), 10000);
      this.code = "";
      this.notice = "Sesión iniciada. Administra únicamente tus subbots.";
    } catch (error) {
      this.error = this.errorMessage(error);
    } finally {
      this.busy = false;
      this.changeDetector.markForCheck();
    }
  }

  async createSession(): Promise<void> {
    this.busy = true;
    this.error = "";
    this.notice = "";
    this.pairingCode = "";
    this.qrCode = "";
    try {
      const result = await this.api.createSession(this.linkMethod);
      this.sessions = [result.session];
      this.prefixDraft = result.session.prefix;
      this.pairingCode = result.pairingCode;
      this.qrCode = result.qrCode;
      this.notice = this.qrCode
        ? "Escanea el QR desde Dispositivos vinculados. Después, espera la autorización del propietario."
        : result.pairingCode
          ? "Introduce el código en WhatsApp > Dispositivos vinculados > Vincular un dispositivo. Después, espera la autorización del propietario."
          : "Tu subbot ya está conectado, pero necesita autorización del propietario para poder usarse.";
    } catch (error) {
      this.error = this.errorMessage(error);
    } finally {
      this.busy = false;
      this.changeDetector.markForCheck();
    }
  }

  async action(session: SubbotSession, action: "enable" | "stop" | "restart" | "remove"): Promise<void> {
    if (action === "remove" && !window.confirm("Se desconectará esta cuenta y se eliminarán sus credenciales guardadas. ¿Continuar?")) return;
    this.busy = true;
    this.error = "";
    this.pairingCode = "";
    this.qrCode = "";
    try {
      const result = await this.api.action(session.id, action, this.linkMethod);
      this.pairingCode = result.pairingCode || "";
      this.qrCode = result.qrCode || "";
      const state = await this.api.load();
      this.applyBootstrap(state);
      this.notice = action === "remove"
        ? "Subbot desvinculado."
        : this.qrCode
          ? "Escanea el QR desde Dispositivos vinculados. Después, espera la autorización del propietario."
        : this.pairingCode
          ? "Introduce el código en WhatsApp > Dispositivos vinculados > Vincular un dispositivo. Después, espera la autorización del propietario."
          : "Estado actualizado.";
    } catch (error) {
      this.error = this.errorMessage(error);
    } finally {
      this.busy = false;
      this.changeDetector.markForCheck();
    }
  }

  async saveSettings(session: SubbotSession): Promise<void> {
    this.busy = true;
    this.error = "";
    try {
      await this.api.saveSettings(session.id, this.prefixDraft);
      this.sessions = this.sessions.map((item) =>
        item.id === session.id ? { ...item, prefix: this.prefixDraft.trim() } : item,
      );
      this.notice = "Configuración guardada.";
    } catch (error) {
      this.error = this.errorMessage(error);
    } finally {
      this.busy = false;
      this.changeDetector.markForCheck();
    }
  }

  async setCommand(session: SubbotSession, command: string, enabled: boolean): Promise<void> {
    this.busy = true;
    this.error = "";
    try {
      await this.api.setCommand(session.id, command, enabled);
      session.commands[command] = enabled;
      this.notice = `Comando ${command} ${enabled ? "activado" : "desactivado"} para tu subbot.`;
    } catch (error) {
      this.error = this.errorMessage(error);
    } finally {
      this.busy = false;
      this.changeDetector.markForCheck();
    }
  }

  async logout(): Promise<void> {
    this.busy = true;
    try {
      await this.api.logout();
      this.authenticated = false;
      this.sessions = [];
      this.phone = "";
      this.code = "";
      this.step = "phone";
      if (this.refreshTimer) clearInterval(this.refreshTimer);
      this.refreshTimer = undefined;
      await this.api.initializeCsrf();
    } catch (error) {
      this.error = this.errorMessage(error);
    } finally {
      this.busy = false;
      this.changeDetector.markForCheck();
    }
  }

  statusLabel(status: string): string {
    return ({
      open: "Conectado",
      starting: "Iniciando",
      connecting: "Conectando",
      pending: "Vinculación pendiente",
      stopped: "Detenido",
      closed: "Desconectado",
      "logged-out": "Sesión cerrada en WhatsApp",
      error: "Error",
    } as Record<string, string>)[status] || status;
  }

  private applyBootstrap(state: SubbotBootstrap): void {
    this.authenticated = state.authenticated;
    this.canCreate = state.canCreate;
    this.phone = state.phone || this.phone;
    this.sessions = state.sessions || [];
    this.commands = state.commands || [];
    this.prefixDraft = this.sessions[0]?.prefix || "!";
  }

  private async refreshStatus(): Promise<void> {
    if (this.busy || !this.authenticated) return;
    try {
      const currentPrefix = this.prefixDraft;
      const state = await this.api.load();
      this.applyBootstrap(state);
      if (this.sessions.length) this.prefixDraft = currentPrefix;
    } catch (error) {
      this.error = this.errorMessage(error);
    } finally {
      this.changeDetector.markForCheck();
    }
  }

  private errorMessage(error: unknown): string {
    if (error instanceof HttpErrorResponse) {
      const body = typeof error.error === "string" ? error.error : error.error?.error;
      return body || `Error del servidor (${error.status}).`;
    }
    return error instanceof Error ? error.message : "Ocurrió un error inesperado.";
  }
}
