import { useState } from "react";
import { useRuntime } from "../context/RuntimeContext";
import { AelvoMark } from "../components/Icons";

export default function WelcomePage({ onDone }: { onDone: () => void }) {
  const { status, runtimeState } = useRuntime();
  const [step, setStep] = useState(0);
  const provider = runtimeState?.provider as { configured?: boolean; model?: string; name?: string } | undefined;

  const steps = [
    {
      title: "Welcome to AELVO",
      body: "Your local-first personal AI companion for conversation, voice, tasks, and governed computer assistance.",
    },
    {
      title: "Intelligence & Connectivity",
      body: provider?.configured
        ? `Provider ready: ${provider.model ?? provider.name}. Credentials remain in your OS secure store.`
        : "No cloud API key is configured yet. You can skip this step and use local tasks, memory, and workspace tools immediately, or configure a key later in Settings.",
    },
    {
      title: "Privacy by Default",
      body: "Microphone capture, wake-word standby, and screen observation stay disabled until you explicitly activate them. Destructive actions always ask for your approval.",
    },
  ];

  const current = steps[step]!;

  return (
    <div
      className="min-h-screen flex items-center justify-center px-4"
      style={{ backgroundColor: "var(--bg-canvas)", color: "var(--text-primary)" }}
    >
      <div
        className="w-full max-w-md rounded-2xl border p-7 space-y-6"
        style={{ backgroundColor: "var(--bg-surface)", borderColor: "var(--border-subtle)" }}
      >
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <AelvoMark size={22} />
            <span className="text-sm font-semibold">AELVO</span>
          </div>
          <span className="text-xs" style={{ color: "var(--text-muted)" }}>
            Step {step + 1} of {steps.length}
          </span>
        </div>

        <div className="space-y-2">
          <h1 className="text-xl font-semibold tracking-tight">{current.title}</h1>
          <p className="text-sm leading-relaxed" style={{ color: "var(--text-secondary)" }}>
            {current.body}
          </p>
          <p className="text-xs pt-1" style={{ color: "var(--text-muted)" }}>
            Runtime status: {status === "connected" ? "Connected" : "Starting…"}
          </p>
        </div>

        <div className="flex items-center justify-between pt-2">
          <button
            type="button"
            onClick={onDone}
            className="text-xs hover:underline"
            style={{ color: "var(--text-muted)" }}
          >
            Skip setup
          </button>

          <div className="flex gap-2">
            {step > 0 && (
              <button
                type="button"
                onClick={() => setStep((s) => s - 1)}
                className="px-3.5 py-2 rounded-lg text-xs font-medium border hover:bg-[var(--bg-hover)]"
                style={{ borderColor: "var(--border-subtle)" }}
              >
                Back
              </button>
            )}
            {step < steps.length - 1 ? (
              <button
                type="button"
                onClick={() => setStep((s) => s + 1)}
                className="px-4 py-2 rounded-lg text-xs font-semibold"
                style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
              >
                Continue
              </button>
            ) : (
              <button
                type="button"
                onClick={onDone}
                className="px-4 py-2 rounded-lg text-xs font-semibold"
                style={{ backgroundColor: "var(--accent)", color: "var(--accent-fg)" }}
              >
                Start using AELVO
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
