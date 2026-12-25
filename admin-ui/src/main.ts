import { provideHttpClient } from "@angular/common/http";
import { bootstrapApplication } from "@angular/platform-browser";
import { AppComponent } from "./app/app.component";
import { GroupAdminComponent } from "./app/group-admin.component";

const rootComponent = window.location.pathname.startsWith("/group-admin")
  ? GroupAdminComponent
  : AppComponent;

bootstrapApplication(rootComponent, {
  providers: [provideHttpClient()],
}).catch((error: unknown) => console.error("No se pudo iniciar el panel Angular:", error));
