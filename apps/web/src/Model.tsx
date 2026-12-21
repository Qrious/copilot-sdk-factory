import type { FactoryInfo } from "./api.ts";

/** What the board shows for a model: `auto` is Copilot's own choice. */
export function modelNote(model: string, models: FactoryInfo["models"]): string {
  const notes = [model === "auto" ? "Copilot picks" : "", model === models.default ? "factory default" : ""].filter(Boolean);
  return notes.join(" · ") || "from factory.yaml";
}

/** The model as a small label, on cards and in the session's header. */
export function ModelChip({ model }: { model: string }) {
  return <span className="chip model" title="The model this goal's sessions run with">{model}</span>;
}

/** The picker in the New task dialog: one card per model the factory offers. */
export function ModelCards({ models, value, onChange }: { models: FactoryInfo["models"]; value: string; onChange: (model: string) => void }) {
  return (
    <fieldset className="choice">
      <legend>Model <span className="field-hint">for this session and its follow-ups</span></legend>
      <div className="model-cards">
        {models.offered.map((model) => (
          <label key={model} className={model === value ? "model-card on" : "model-card"}>
            <input type="radio" name="model" checked={model === value} onChange={() => onChange(model)} />
            <span className="model-card-text">
              <span className="mono">{model}</span>
              <span className="field-hint">{modelNote(model, models)}</span>
            </span>
          </label>
        ))}
      </div>
      {models.offered.length < 3 && (
        <p className="field-hint">List more under <code>sessions.models</code> in factory.yaml to pick from them here.</p>
      )}
    </fieldset>
  );
}

/** The same choice where there is little room: the reply box and a ticket's start form. */
export function ModelSelect({ models, value, onChange, disabled }: { models: FactoryInfo["models"]; value: string; onChange: (model: string) => void; disabled?: boolean }) {
  // A goal can carry a model that factory.yaml no longer lists; the next session then runs with the default.
  const options = models.offered.includes(value) ? models.offered : [value, ...models.offered];
  return (
    <select className="model-select mono" aria-label="Model" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
      {options.map((model) => (
        <option key={model} value={model}>{model}{models.offered.includes(model) ? "" : " (no longer offered)"}</option>
      ))}
    </select>
  );
}
