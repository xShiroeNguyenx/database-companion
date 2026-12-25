import { ENVIRONMENTS } from "../lib/safety";
import { useReadOnly } from "../stores/connections";
import type { ConnectionProfile } from "../types/db";

// Fixed colours: the light theme turns the dark shades of the ramps pale.
const COLORS: Record<string, string> = {
  production: "bg-[#b91c1c] text-white",
  staging: "bg-[#b45309] text-white",
  development: "bg-[#065f46] text-white",
};

/** Environment and read-only marks of a connection; nothing when it has neither. */
export function EnvBadge({ profile }: { profile: ConnectionProfile }) {
  const readOnly = useReadOnly(profile.id);
  const env = ENVIRONMENTS.find((e) => e.value && e.value === profile.environment);
  return (
    <>
      {env && (
        <span className={`shrink-0 rounded px-1 text-[9px] font-semibold leading-4 ${COLORS[env.value]}`} title={`${env.label} connection`}>
          {env.short}
        </span>
      )}
      {readOnly && (
        <span className="shrink-0 rounded bg-zinc-700 px-1 text-[9px] font-semibold leading-4 text-zinc-100" title="Read-only connection: nothing can be changed">
          READ-ONLY
        </span>
      )}
    </>
  );
}
