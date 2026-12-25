import { provideHttpClient } from "@angular/common/http";
import { bootstrapApplication } from "@angular/platform-browser";
import { AppComponent } from "./app/app.component";
import { GroupAdminComponent } from "./app/group-admin.component";
import { PortalHomeComponent } from "./app/portal-home.component";
import { SubbotAdminComponent } from "./app/subbot-admin.component";

const rootComponent = window.location.pathname.startsWith("/group-admin")
  ? GroupAdminComponent
  : window.location.pathname.startsWith("/subbot-admin")
    ? SubbotAdminComponent
    : window.location.pathname.startsWith("/admin")
      ? AppComponent
      : PortalHomeComponent;

bootstrapApplication(rootComponent, {
  providers: [provideHttpClient()],
}).catch((error: unknown) => console.error("No se pudo iniciar el panel Angular:", error));
