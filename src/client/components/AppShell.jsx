import { Outlet, useLocation } from "react-router-dom";
import { ToastProvider } from "./Toast.jsx";
import "../hr-controls-disabled.css";

export default function AppShell() {
  const location = useLocation();
  const pathname = location.pathname.toLowerCase().replace(/\/+$/, "");
  const hrPage = (pathname === "/hr" || pathname.startsWith("/hr/")) && pathname !== "/hr/login";
  const hrAlerts = pathname === "/alerts/manage" && new URLSearchParams(location.search).get("sender")?.toLowerCase() === "hr";
  const disableHrControls = hrPage || hrAlerts;
  function blockAction(event) { event.preventDefault(); event.stopPropagation(); }

  return (
    <ToastProvider>
      {disableHrControls ? <div className="hrControlsDisabled">
        <fieldset className="hrDisabledContent" disabled inert={true} aria-disabled="true" onClickCapture={blockAction} onSubmitCapture={blockAction}>
          <Outlet />
        </fieldset>
      </div> : <Outlet />}
    </ToastProvider>
  );
}
