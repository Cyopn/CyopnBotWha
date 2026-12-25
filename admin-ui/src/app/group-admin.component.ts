import { CommonModule } from "@angular/common";
import { HttpErrorResponse } from "@angular/common/http";
import { ChangeDetectorRef, Component, OnInit, inject } from "@angular/core";
import { FormsModule } from "@angular/forms";
import {
  GroupAdminApiService,
  ManagedGroup,
} from "./group-admin-api.service";

@Component({
  selector: "app-group-admin",
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: "./group-admin.component.html",
})
export class GroupAdminComponent implements OnInit {
  private readonly api = inject(GroupAdminApiService);
  private readonly changeDetector = inject(ChangeDetectorRef);

  phone = "";
  code = "";
  step: "phone" | "code" = "phone";
  authenticated = false;
  groups: ManagedGroup[] = [];
  loading = true;
  busy = false;
  error = "";
  notice = "";

  async ngOnInit(): Promise<void> {
    try {
      await this.api.initializeCsrf();
      const session = await this.api.loadGroups();
      if (!session.authenticated) return;
      if (!session.phone) throw new Error("La sesión no incluye un número de administrador válido.");
      this.phone = session.phone;
      this.groups = session.groups;
      this.authenticated = true;
    } catch (error) {
      if (!(error instanceof HttpErrorResponse) || error.status !== 401) {
        this.error = this.errorMessage(error);
      }
    } finally {
      this.loading = false;
      this.changeDetector.markForCheck();
    }
  }

  async requestCode(): Promise<void> {
    this.busy = true;
    this.error = "";
    this.notice = "";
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
    this.notice = "";
    try {
      await this.api.verifyCode(this.phone, this.code);
      const session = await this.api.loadGroups();
      if (!session.authenticated || !session.phone) {
        throw new Error("No se pudo confirmar la sesión de administrador.");
      }
      this.phone = session.phone;
      this.groups = session.groups;
      this.authenticated = true;
      this.code = "";
      this.notice = "Sesión iniciada. Solo aparecen los grupos donde eres administrador.";
    } catch (error) {
      this.error = this.errorMessage(error);
    } finally {
      this.busy = false;
      this.changeDetector.markForCheck();
    }
  }

  async save(group: ManagedGroup): Promise<void> {
    this.busy = true;
    this.error = "";
    this.notice = "";
    try {
      const result = await this.api.saveSettings(group.id, group.settings);
      const groupName = group.name || group.id;
      this.notice = result.notification === "failed"
        ? `Configuración guardada para ${groupName}, pero no se pudo enviar el aviso al grupo.`
        : result.notification === "unchanged"
          ? `La configuración de ${groupName} ya tenía esos valores; no se envió ningún aviso.`
          : `Configuración guardada y notificada en ${groupName}.`;
    } catch (error) {
      this.error = this.errorMessage(error);
    } finally {
      this.busy = false;
      this.changeDetector.markForCheck();
    }
  }

  async logout(): Promise<void> {
    this.busy = true;
    this.error = "";
    try {
      await this.api.logout();
      this.authenticated = false;
      this.groups = [];
      this.phone = "";
      this.code = "";
      this.step = "phone";
      await this.api.initializeCsrf();
    } catch (error) {
      this.error = this.errorMessage(error);
    } finally {
      this.busy = false;
      this.changeDetector.markForCheck();
    }
  }

  updateLimit(group: ManagedGroup, value: string): void {
    group.settings.antiSpamLimit = Number(value);
  }

  updateWindow(group: ManagedGroup, value: string): void {
    group.settings.antiSpamWindowSeconds = Number(value);
  }

  private errorMessage(error: unknown): string {
    if (error instanceof HttpErrorResponse) {
      const body = typeof error.error === "string" ? error.error : error.error?.error;
      return body || `Error del servidor (${error.status}).`;
    }
    return error instanceof Error ? error.message : "Ocurrió un error inesperado.";
  }
}
