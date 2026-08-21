/** @jsxImportSource react */
import { useState } from "react";
import { Loader2, X } from "lucide-react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldLegend,
  FieldSet,
} from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Textarea } from "@/components/ui/textarea";
import { t } from "@/i18n";

import {
  customEndpointAuthSchemes,
  type CustomEndpointAuthScheme,
  type CustomEndpointDialect,
  type CustomEndpointDraft,
  type CustomEndpointModelDraft,
} from "./custom-endpoint-config";
import type { CustomEndpointProbeRequest, CustomEndpointProbeResponse } from "./custom-endpoint-actions";
import {
  applyProbeResult,
  initialFormState,
  setDialect,
  setEnvKey,
  setName,
  toDraft,
  toProbeRequest,
  type CustomEndpointFormState,
} from "./custom-endpoint-form-state";

export type CustomEndpointFormProps = {
  editing: CustomEndpointDraft | null;
  takenProviderIds: string[];
  busy: boolean;
  error: string | null;
  onProbe: (input: CustomEndpointProbeRequest) => Promise<CustomEndpointProbeResponse>;
  onSave: (draft: CustomEndpointDraft, credential: string | null) => Promise<void>;
  onCancel: () => void;
};

const DIALECTS: CustomEndpointDialect[] = ["anthropic", "openai"];

const DIALECT_LABEL_KEYS: Record<CustomEndpointDialect, string> = {
  anthropic: "providers.custom_endpoint_dialect_anthropic",
  openai: "providers.custom_endpoint_dialect_openai",
};

const AUTH_SCHEME_LABEL_KEYS: Record<CustomEndpointAuthScheme, string> = {
  "x-api-key": "providers.custom_endpoint_auth_x_api_key",
  bearer: "providers.custom_endpoint_auth_bearer",
  "custom-header": "providers.custom_endpoint_auth_custom_header",
};

const emptyModel = (): CustomEndpointModelDraft => ({ id: "", wireId: null, name: "", catalog: null });

export function CustomEndpointForm(props: CustomEndpointFormProps) {
  const [state, setState] = useState<CustomEndpointFormState>(() =>
    initialFormState(props.editing, props.takenProviderIds),
  );
  // props.busy reflects the shared provider-auth store's busy flag, which
  // this feature's save/probe actions never set (they don't go through
  // startProviderAuth). Track the round trip locally so Save/Test disable
  // and show a spinner for the actual network call, and a double-click
  // during a multi-second gateway round trip can't fire twice.
  const [localBusy, setLocalBusy] = useState(false);

  const disabled = props.busy || localBusy;
  // The stored credential never comes back to the browser (see the "keep the
  // stored credential" contract in initialFormState), so testing an existing
  // endpoint with a blank credential field would probe unauthenticated and
  // report a false "Authentication failed" on a working gateway.
  const testNeedsCredential = props.editing !== null && !state.credential.trim();
  const authSchemes = customEndpointAuthSchemes(state.dialect);
  const baseUrlHelpKey =
    state.dialect === "anthropic"
      ? "providers.custom_endpoint_base_url_help_anthropic"
      : "providers.custom_endpoint_base_url_help_openai";

  const handleDialectChange = (dialect: CustomEndpointDialect) => {
    setState((current) => setDialect(current, dialect));
  };

  const handleAuthSchemeChange = (authScheme: CustomEndpointAuthScheme) => {
    setState((current) => ({ ...current, authScheme }));
  };

  const handleTest = () => {
    if (disabled || testNeedsCredential) return;
    setLocalBusy(true);
    void props
      .onProbe(toProbeRequest(state))
      .then((result) => setState((current) => applyProbeResult(current, result)))
      .catch((error: unknown) => {
        setState((current) => ({
          ...current,
          error: error instanceof Error ? error.message : String(error),
        }));
      })
      .finally(() => setLocalBusy(false));
  };

  const handleSave = () => {
    if (disabled) return;
    const result = toDraft(state);
    if ("error" in result) {
      setState((current) => ({ ...current, error: result.error }));
      return;
    }
    setLocalBusy(true);
    void props.onSave(result.draft, result.credential)
      .catch((error: unknown) => {
        setState((current) => ({
          ...current,
          error: error instanceof Error ? error.message : String(error),
        }));
      })
      .finally(() => setLocalBusy(false));
  };

  const updateModel = (index: number, patch: Partial<CustomEndpointModelDraft>) => {
    setState((current) => ({
      ...current,
      models: current.models.map((model, modelIndex) => (modelIndex === index ? { ...model, ...patch } : model)),
    }));
  };

  const removeModel = (index: number) => {
    setState((current) => ({
      ...current,
      models: current.models.filter((_, modelIndex) => modelIndex !== index),
    }));
  };

  const addModel = () => {
    setState((current) => ({ ...current, models: [...current.models, emptyModel()] }));
  };

  const errorMessage = state.error ?? props.error;

  return (
    <FieldGroup>
      <Field>
        <FieldLabel htmlFor="cep-name">{t("providers.custom_endpoint_name_label")}</FieldLabel>
        <Input
          id="cep-name"
          value={state.name}
          onChange={(event) =>
            setState((current) => setName(current, event.target.value, props.takenProviderIds))
          }
          disabled={disabled}
        />
      </Field>

      <FieldSet>
        <FieldLegend variant="label">{t("providers.custom_endpoint_dialect_label")}</FieldLegend>
        <RadioGroup value={state.dialect} onValueChange={handleDialectChange}>
          {DIALECTS.map((dialect) => (
            <FieldLabel key={dialect} htmlFor={`cep-dialect-${dialect}`}>
              <Field orientation="horizontal" size="sm">
                <RadioGroupItem value={dialect} id={`cep-dialect-${dialect}`} disabled={disabled} />
                {t(DIALECT_LABEL_KEYS[dialect])}
              </Field>
            </FieldLabel>
          ))}
        </RadioGroup>
      </FieldSet>

      <Field>
        <FieldLabel htmlFor="cep-base-url">{t("providers.custom_endpoint_base_url_label")}</FieldLabel>
        <Input
          id="cep-base-url"
          value={state.baseUrl}
          onChange={(event) => setState((current) => ({ ...current, baseUrl: event.target.value }))}
          disabled={disabled}
        />
        <FieldDescription>
          {t(baseUrlHelpKey, { base: state.baseUrl.trim() || "https://gateway.example.com/v1" })}
        </FieldDescription>
      </Field>

      <FieldSet>
        <FieldLegend variant="label">{t("providers.custom_endpoint_auth_label")}</FieldLegend>
        <RadioGroup value={state.authScheme} onValueChange={handleAuthSchemeChange}>
          {authSchemes.map((scheme) => (
            <FieldLabel key={scheme} htmlFor={`cep-auth-${scheme}`}>
              <Field orientation="horizontal" size="sm">
                <RadioGroupItem value={scheme} id={`cep-auth-${scheme}`} disabled={disabled} />
                {t(AUTH_SCHEME_LABEL_KEYS[scheme])}
              </Field>
            </FieldLabel>
          ))}
        </RadioGroup>
      </FieldSet>

      {state.authScheme === "custom-header" ? (
        <Field>
          <FieldLabel htmlFor="cep-header-name">{t("providers.custom_endpoint_header_name_label")}</FieldLabel>
          <Input
            id="cep-header-name"
            value={state.authHeaderName}
            onChange={(event) => setState((current) => ({ ...current, authHeaderName: event.target.value }))}
            disabled={disabled}
          />
        </Field>
      ) : null}

      <Field>
        <FieldLabel htmlFor="cep-credential">{t("providers.custom_endpoint_credential_label")}</FieldLabel>
        <Input
          id="cep-credential"
          type="password"
          value={state.credential}
          onChange={(event) => setState((current) => ({ ...current, credential: event.target.value }))}
          disabled={disabled}
          autoComplete="off"
        />
        {props.editing ? (
          <FieldDescription>{t("providers.custom_endpoint_credential_keep")}</FieldDescription>
        ) : null}
      </Field>

      <Field>
        <FieldLabel htmlFor="cep-env-key">{t("providers.custom_endpoint_env_key_label")}</FieldLabel>
        <Input
          id="cep-env-key"
          value={state.credentialEnvKey}
          onChange={(event) => setState((current) => setEnvKey(current, event.target.value))}
          disabled={disabled || Boolean(props.editing)}
          readOnly={Boolean(props.editing)}
        />
        <FieldDescription>{t("providers.custom_endpoint_env_key_help")}</FieldDescription>
      </Field>

      <Field>
        <FieldLabel htmlFor="cep-headers">{t("providers.custom_endpoint_headers_label")}</FieldLabel>
        <Textarea
          id="cep-headers"
          value={state.headersText}
          onChange={(event) => setState((current) => ({ ...current, headersText: event.target.value }))}
          disabled={disabled}
          rows={3}
          className="font-mono"
        />
        <FieldDescription>{t("providers.custom_endpoint_headers_help")}</FieldDescription>
      </Field>

      <FieldSet>
        <FieldLegend variant="label">{t("providers.custom_endpoint_models_label")}</FieldLegend>
        {state.models.map((model, index) => (
          <div key={index} className="flex items-start gap-2 rounded-lg border border-border p-3">
            <div className="grid flex-1 gap-2 sm:grid-cols-3">
              <Field size="sm">
                <FieldLabel htmlFor={`cep-model-id-${index}`}>
                  {t("providers.custom_endpoint_model_id_label")}
                </FieldLabel>
                <Input
                  id={`cep-model-id-${index}`}
                  value={model.id}
                  onChange={(event) => updateModel(index, { id: event.target.value })}
                  disabled={disabled}
                />
              </Field>
              <Field size="sm">
                <FieldLabel htmlFor={`cep-model-name-${index}`}>
                  {t("providers.custom_endpoint_model_name_label")}
                </FieldLabel>
                <Input
                  id={`cep-model-name-${index}`}
                  value={model.name}
                  onChange={(event) => updateModel(index, { name: event.target.value })}
                  disabled={disabled}
                />
              </Field>
              <Field size="sm">
                <FieldLabel htmlFor={`cep-model-wire-id-${index}`}>
                  {t("providers.custom_endpoint_model_wire_id_label")}
                </FieldLabel>
                <Input
                  id={`cep-model-wire-id-${index}`}
                  value={model.wireId ?? ""}
                  onChange={(event) => updateModel(index, { wireId: event.target.value || null })}
                  disabled={disabled}
                />
              </Field>
            </div>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t("common.remove")}
              onClick={() => removeModel(index)}
              disabled={disabled}
            >
              <X className="size-4" />
            </Button>
          </div>
        ))}
        <Button variant="outline" size="sm" onClick={addModel} disabled={disabled}>
          {t("providers.custom_endpoint_add_model")}
        </Button>
      </FieldSet>

      {state.probeDetail ? (
        <Alert>
          <AlertDescription>{state.probeDetail}</AlertDescription>
        </Alert>
      ) : null}

      {errorMessage ? <FieldError>{errorMessage}</FieldError> : null}

      {testNeedsCredential ? (
        <FieldDescription>{t("providers.custom_endpoint_test_needs_credential")}</FieldDescription>
      ) : null}

      <div className="flex items-center justify-between gap-2">
        <Button variant="outline" onClick={handleTest} disabled={disabled || testNeedsCredential}>
          {disabled ? <Loader2 className="size-4 animate-spin" /> : null}
          {t("providers.custom_endpoint_test")}
        </Button>
        <div className="flex items-center gap-2">
          <Button variant="ghost" onClick={props.onCancel} disabled={disabled}>
            {t("common.cancel")}
          </Button>
          <Button onClick={handleSave} disabled={disabled}>
            {disabled ? <Loader2 className="size-4 animate-spin" /> : null}
            {t("providers.custom_endpoint_save")}
          </Button>
        </div>
      </div>
    </FieldGroup>
  );
}
