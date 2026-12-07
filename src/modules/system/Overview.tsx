import { invoke } from "@tauri-apps/api/core";
import { useEffect, useState, type ReactNode } from "react";
import { useT } from "../../i18n";
import { useSettings } from "../../settings/store";
import type { OverviewSettings } from "../../ipc/settings";
import type { Size } from "../../island/geometry";
import "./overview.css";

export const MODULES = ["cpu", "gpu", "memory", "swap", "storage", "temperature", "load", "battery", "network"] as const;

export function overviewSize(settings: OverviewSettings): Size {
  const count = MODULES.filter((tile) => settings[tile]).length;
  return [540, Math.min(293, 85 + Math.ceil(count / 2) * 70), 29];
}

interface Capacity {
  used: number;
  total: number;
}

interface Snapshot {
  os: string;
  logo: string | null;
  kernel: string;
  uptime: number;
  cpu: string | null;
  threads: number;
  cpuPercent: number | null;
  memory: Capacity | null;
  swap: Capacity | null;
  storage: Capacity | null;
  gpus: { name: string }[];
  gpuLoads: (number | null)[];
  temperature: number | null;
  load: [number, number, number] | null;
  battery: { percent: number; status: string } | null;
  network: { interface: string; down: number | null; up: number | null } | null;
}

const size = (bytes: number) => (bytes / (1024 ** 3)).toFixed(1);
const ratio = (capacity: Capacity | null) => capacity ? 100 * capacity.used / capacity.total : null;

function usage(capacity: Capacity | null, unit: string) {
  return capacity ? `${size(capacity.used)} / ${size(capacity.total)} ${unit}` : null;
}

function Metric({ label, value, detail, percent }: { label: string; value: ReactNode; detail?: string; percent: number | null }) {
  return (
    <div className="overview-metric">
      <div className="overview-metric-line">
        <span className="overview-label">{label}</span>
        <span className="overview-value">{value}</span>
      </div>
      {detail && <span className="overview-detail" title={detail}>{detail}</span>}
      {percent !== null && <div className="overview-track" aria-hidden="true">
        <span style={{ transform: `scaleX(${Math.min(1, Math.max(0, percent / 100))})` }} />
      </div>}
    </div>
  );
}

export function OverviewIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="5" width="18" height="13" rx="3" />
      <path d="M7 12h2l2-3 2 6 2-3h2M9 21h6m-3-3v3" />
    </svg>
  );
}

export function Overview() {
  const t = useT().overview;
  const config = useSettings().overview;
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      try {
        const data = await invoke<Snapshot>("system_overview");
        if (live) {
          setSnapshot(data);
          setFailed(false);
        }
      } catch {
        if (live) setFailed(true);
      } finally {
        if (live) timer = setTimeout(read, 2000);
      }
    };
    void read();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, []);
  if (!snapshot) return <div className="overview-empty" role="status">{failed ? t.unavailable : t.loading}</div>;

  const { os, logo, kernel, uptime, cpu, threads, cpuPercent, memory, swap, storage, gpus, gpuLoads, temperature, load, battery, network } = snapshot;
  const percent = (value: number | null) => value === null ? null : `${value}%`;
  const gpu = gpus[0];
  const mins = Math.floor(uptime / 60);
  const time = mins >= 1440 ? t.days(Math.floor(mins / 1440), Math.floor(mins / 60) % 24) : t.hours(Math.floor(mins / 60), mins % 60);
  const rate = (bytes: number | null | undefined) => {
    if (bytes == null) return "…";
    if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)} MiB/s`;
    return `${(bytes / 1024).toFixed(0)} KiB/s`;
  };
  return (
    <section className="overview" aria-label={t.title}>
      <div className="overview-header">
        {config.logo && logo && <img className="overview-mark" src={logo} alt="" draggable={false} />}
        <div className="overview-os">
          <span className="overview-name">{os}</span>
          {config.kernel && kernel && <span className="overview-detail" title={kernel}>{kernel}</span>}
        </div>
        {config.uptime && <div className="overview-uptime">
          <span className="overview-label">{t.uptime}</span>
          <span className="overview-value">{time}</span>
        </div>}
      </div>
      <div className="overview-grid">
        {config.cpu && <Metric label="CPU" value={percent(cpuPercent) ?? t.threads(threads)} detail={cpu ?? t.threads(threads)} percent={cpuPercent} />}
        {config.memory && <Metric label={t.memory} value={usage(memory, t.gib) ?? t.unavailable} percent={ratio(memory)} />}
        {config.gpu && <Metric label="GPU" value={percent(gpuLoads[0] ?? null) ?? (gpu ? undefined : t.unavailable)} detail={gpus.map((device) => device.name).join(" / ")} percent={gpuLoads[0] ?? null} />}
        {config.storage && <Metric label={t.storage} value={usage(storage, t.gib) ?? t.unavailable} percent={ratio(storage)} />}
        {config.swap && <Metric label={t.swap} value={usage(swap, t.gib) ?? t.unavailable} percent={ratio(swap)} />}
        {config.network && <Metric label={t.network} value={network ? network.interface : t.unavailable}
          detail={network ? `↓ ${rate(network.down)}   ↑ ${rate(network.up)}` : undefined} percent={null} />}
        {config.temperature && <Metric label={t.temperature} value={temperature === null ? t.unavailable : `${temperature.toFixed(1)} °C`} percent={null} />}
        {config.load && <Metric label={t.load} value={load?.[0].toFixed(2) ?? t.unavailable}
          detail={load ? t.loadDetail(load[1].toFixed(2), load[2].toFixed(2)) : undefined} percent={null} />}
        {config.battery && <Metric label={t.battery} value={battery ? `${battery.percent}%` : t.unavailable}
          detail={battery ? t.batteryState[battery.status] ?? battery.status : undefined} percent={battery?.percent ?? null} />}
      </div>
    </section>
  );
}
