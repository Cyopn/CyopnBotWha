import { CommonModule } from "@angular/common";
import { HttpErrorResponse } from "@angular/common/http";
import { Component, OnDestroy, OnInit, inject } from "@angular/core";
import { FormsModule } from "@angular/forms";
import { AdminApiService, AdminData } from "./admin-api.service";

type Section = "overview" | "access" | "commands" | "subbots" | "activity" | "system";

@Component({
  selector: "app-root",
  standalone: true,
  imports: [CommonModule, FormsModule],
  templateUrl: "./app.component.html",
})
export class AppComponent implements OnInit, OnDestroy {
  private readonly api = inject(AdminApiService);
  private refreshTimer?: ReturnType<typeof setInterval>;

  data?: AdminData;
  loading = true;
  busy = false;
  error = "";
  notice = "";
  section: Section = "overview";
  directoryTab: "groups" | "users" = "groups";
  search = "";
  from = "";
  to = "";
  groupId = "";
  commandFilter = "";
  theme: "dark" | "light" = "dark";
  backupFile?: File;

  async ngOnInit(): Promise<void> {
    this.theme = localStorage.getItem("cyopn-admin-theme") === "light" ? "light" : "dark";
    document.documentElement.dataset["theme"] = this.theme;
    await this.refresh();
    this.refreshTimer = setInterval(() => void this.refresh(false), 15000);
  }

  ngOnDestroy(): void {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
  }

  get groups(): any[] {
    return Object.values(this.data?.groups || {});
  }

  get users(): any[] {
    const users = Object.values(this.data?.users || {});
    return users.sort((a, b) => Number(this.isPending(b)) - Number(this.isPending(a)));
  }

  get filteredGroups(): any[] {
    const query = this.search.trim().toLowerCase();
    return this.groups.filter((group) =>
      !query || `${group.name || ""} ${group.id}`.toLowerCase().includes(query),
    );
  }

  get filteredUsers(): any[] {
    const query = this.search.trim().toLowerCase();
    return this.users.filter((user) =>
      !query || `${user.name || ""} ${user.id}`.toLowerCase().includes(query),
    );
  }

  get commandUsage(): Record<string, number> {
    const totals: Record<string, number> = {};
    for (const daily of Object.values(this.data?.metrics.commands || {})) {
      for (const [name, metric] of Object.entries(daily)) {
        totals[name] = (totals[name] || 0) + (Number(metric?.total) || 0);
      }
    }
    return totals;
  }

  get messageDays(): Array<[string, { total?: number; groups?: number; direct?: number }]> {
    return Object.entries(this.data?.metrics.messages || {})
      .sort(([a], [b]) => b.localeCompare(a))
      .slice(0, 7);
  }

  get pendingUsers(): number {
    return this.users.filter((user) => this.isPending(user)).length;
  }

  todayMessages(): number {
    const today = new Date().toISOString().slice(0, 10);
    return Number(this.data?.metrics.messages[today]?.total) || 0;
  }

  enabledCommands(): number {
    return (this.data?.commands || []).filter((item) => this.isCommandEnabled(item.name)).length;
  }

  participants(group: any): any[] {
    return this.users.filter((user) => user.groupIds?.includes(group.id));
  }

  uptimeLabel(): string {
    const seconds = Math.max(0, Number(this.data?.operationalStatus?.["uptimeSeconds"]) || 0);
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    return days ? `${days} d ${hours} h` : `${hours} h ${minutes} min`;
  }

  formatDate(value: unknown): string {
    if (!value) return "—";
    const date = new Date(String(value));
    return Number.isNaN(date.getTime())
      ? String(value)
      : date.toLocaleString("es-MX", { dateStyle: "short", timeStyle: "short" });
  }

  topCommands(): Array<[string, number]> {
    return Object.entries(this.commandUsage)
      .sort(([, first], [, second]) => second - first)
      .slice(0, 10);
  }

  get connectionLabel(): string {
    const connection = this.data?.operationalStatus?.["connection"];
    return connection === "open" ? "Conectado" : connection === "close" ? "Desconectado" : "Iniciando";
  }

  async refresh(showLoading = true): Promise<void> {
    if (showLoading) this.loading = true;
    this.error = "";
    try {
      const filters = this.section === "activity"
        ? { from: this.from, to: this.to, groupId: this.groupId, command: this.commandFilter }
        : {};
      this.data = await this.api.load(filters);
      this.from = this.data.metricsFilter.from;
      this.to = this.data.metricsFilter.to;
      this.groupId = this.data.metricsFilter.groupId;
      this.commandFilter = this.data.metricsFilter.command;
    } catch (error) {
      this.error = this.errorMessage(error);
    } finally {
      this.loading = false;
    }
  }

  async perform(action: string, fields: Record<string, string>, success: string): Promise<void> {
    this.busy = true;
    this.error = "";
    this.notice = "";
    try {
      const result = await this.api.access(action, fields);
      this.notice = result.notice === "approved-notification-failed"
        ? "Usuario autorizado, pero no fue posible notificarle por WhatsApp."
        : success;
      await this.refresh(false);
    } catch (error) {
      this.error = this.errorMessage(error);
    } finally {
      this.busy = false;
    }
  }

  async setCommand(command: string, enabled: boolean): Promise<void> {
    this.busy = true;
    this.error = "";
    try {
      await this.api.command(command, enabled);
      this.notice = `Comando ${command} ${enabled ? "activado" : "desactivado"}.`;
      await this.refresh(false);
    } catch (error) {
      this.error = this.errorMessage(error);
    } finally {
      this.busy = false;
    }
  }

  async saveSubbotConfig(): Promise<void> {
    if (!this.data) return;
    this.busy = true;
    this.error = "";
    try {
      await this.api.updateSubbotConfig(this.data.subbotConfig);
      this.notice = "Configuración global de subbots actualizada.";
      await this.refresh(false);
    } catch (error) {
      this.error = this.errorMessage(error);
    } finally {
      this.busy = false;
    }
  }

  async manageSubbot(session: AdminData["subbotSessions"][number], action: "enable" | "stop" | "restart" | "remove" | "authorize" | "revoke"): Promise<void> {
    if (action === "remove" && !window.confirm(`¿Desvincular y eliminar el subbot de ${session.ownerPhone}? Sus credenciales se borrarán.`)) return;
    this.busy = true;
    this.error = "";
    try {
      const result = await this.api.subbotAction(session.id, action);
      this.notice = action === "remove"
        ? "Subbot eliminado."
        : action === "authorize"
          ? `Uso autorizado para ${session.ownerPhone}.`
          : action === "revoke"
            ? `Autorización revocada para ${session.ownerPhone}.`
        : result.pairingCode
          ? `Código de vinculación para ${session.ownerPhone}: ${result.pairingCode}`
          : "Estado del subbot actualizado.";
      await this.refresh(false);
    } catch (error) {
      this.error = this.errorMessage(error);
    } finally {
      this.busy = false;
    }
  }

  async setSubbotCommand(session: AdminData["subbotSessions"][number], command: string, enabled: boolean): Promise<void> {
    this.busy = true;
    this.error = "";
    try {
      await this.api.setSubbotCommand(session.id, command, enabled);
      session.commands[command] = enabled;
      this.notice = `Comando ${command} actualizado para ${session.ownerPhone}.`;
    } catch (error) {
      this.error = this.errorMessage(error);
    } finally {
      this.busy = false;
    }
  }

  subbotStatus(status: string): string {
    return ({
      open: "Conectado",
      starting: "Iniciando",
      connecting: "Conectando",
      pending: "Vinculación pendiente",
      stopped: "Detenido",
      closed: "Desconectado",
      "logged-out": "Sesión cerrada",
      error: "Error",
    } as Record<string, string>)[status] || status;
  }

  async restoreBackup(): Promise<void> {
    if (!this.backupFile) {
      this.error = "Selecciona un archivo JSON de respaldo.";
      return;
    }
    if (!window.confirm("La restauración reemplazará la configuración de acceso, grupos y usuarios actuales. ¿Continuar?")) {
      return;
    }
    this.busy = true;
    this.error = "";
    try {
      const backup = JSON.parse(await this.backupFile.text());
      const result = await this.api.restore(backup);
      this.notice = `Respaldo restaurado: ${result.restored.groups} grupos y ${result.restored.users} personas.`;
      await this.refresh(false);
    } catch (error) {
      this.error = error instanceof SyntaxError
        ? "El archivo no contiene un JSON válido."
        : this.errorMessage(error);
    } finally {
      this.busy = false;
    }
  }

  async downloadBackup(): Promise<void> {
    this.error = "";
    try {
      const blob = await this.api.downloadBackup();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `cyopn-access-${new Date().toISOString().slice(0, 10)}.json`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      this.error = this.errorMessage(error);
    }
  }

  applyMetricFilters(): void {
    void this.refresh();
  }

  csvUrl(): string {
    const params = new URLSearchParams({
      from: this.from,
      to: this.to,
      groupId: this.groupId,
      command: this.commandFilter,
    });
    return `/admin/metrics.csv?${params.toString()}`;
  }

  toggleTheme(): void {
    this.theme = this.theme === "dark" ? "light" : "dark";
    document.documentElement.dataset["theme"] = this.theme;
    localStorage.setItem("cyopn-admin-theme", this.theme);
  }

  isGroupEnabled(group: any): boolean {
    return !this.data?.config.blacklistGroups.includes(group.id);
  }

  isUserBlocked(user: any): boolean {
    return this.data?.config.blacklistUsers.includes(user.id) || false;
  }

  isPending(user: any): boolean {
    return user.authorizationStatus === "pending" && !this.isUserBlocked(user);
  }

  userStatus(user: any): string {
    if (this.isUserBlocked(user)) return "Bloqueado";
    if (this.isPending(user) && this.data?.config.authorizationMode === "whitelist") return "Pendiente";
    if (
      this.data?.config.authorizationMode === "whitelist" &&
      !(user.groupIds?.length) &&
      user.authorizationStatus !== "approved"
    ) return "Sin grupo";
    return "Permitido";
  }

  isCommandEnabled(name: string): boolean {
    return this.data?.config.commands[name] !== false;
  }

  settingEnabled(group: any, setting: string): boolean {
    return group.settings?.[setting] === true;
  }

  private errorMessage(error: unknown): string {
    if (error instanceof HttpErrorResponse) {
      if (error.status === 401) return "Sesión no autorizada. Vuelve a cargar e inicia sesión.";
      if (error.status === 403) return "La solicitud expiró o fue rechazada por seguridad. Actualiza el panel e inténtalo otra vez.";
      const body = typeof error.error === "string" ? error.error : error.error?.error;
      return body || `Error del servidor (${error.status}).`;
    }
    return error instanceof Error ? error.message : "Ocurrió un error inesperado.";
  }
}
