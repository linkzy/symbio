import { useEffect, useState } from "react";
import { ShieldAlert } from "lucide-react";
import { api, type NodeWarning } from "./api";
import { useI18n } from "./i18n";

/** A red line under the header while Symbio runs on a Node.js with a known vulnerability, and how to fix it. */
export function NodeBanner() {
  const { t } = useI18n();
  const [warning, setWarning] = useState<NodeWarning | null>(null);
  useEffect(() => {
    api
      .node()
      .then(setWarning)
      .catch(() => {});
  }, []);
  if (!warning) return null;
  const installer = warning.fix.match(/: (irm .*|curl .*)$/)?.[1];
  return (
    <div className="node-banner" role="alert" data-testid="node-banner">
      <ShieldAlert size={15} style={{ flex: "none", marginTop: 1 }} />
      <span>
        <strong>{t("node.banner.title", { version: warning.version })}</strong>{" "}
        {warning.advisories.map((a, i) => (
          <span key={a.id}>
            {i > 0 && " · "}
            <a href={a.url} target="_blank" rel="noreferrer">
              {a.id}
            </a>
          </span>
        ))}
        {". "}
        {warning.own && installer ? (
          <>
            {t("node.banner.own")} <code>{installer}</code>
          </>
        ) : (
          t("node.banner.update", { fixed: warning.advisories.map((a) => a.fixed).join(" / ") })
        )}{" "}
        {t("node.banner.remote")}
      </span>
    </div>
  );
}
