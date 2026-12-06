import React from "react";
import { render } from "ink";
import { ProviderWizardModal, type ProviderWizardResult } from "./ProviderWizardModal.js";

export interface PickProviderOptions {
  /** The config the new provider is merged into, so an existing key is kept. */
  existing?: import("../config.js").UserConfig;
  stdout?: NodeJS.WriteStream;
  stdin?: NodeJS.ReadStream;
}

/**
 * Mount the provider wizard as a one-shot prompt.
 *
 * The same seam the other console modals use: `huginn init` and the live console
 * both open a real modal and resolve `undefined` when the user presses Esc, so the
 * host owns the write and the wizard owns the questions.
 */
export async function pickProviderInteractively(
  options: PickProviderOptions = {},
): Promise<ProviderWizardResult | undefined> {
  return new Promise<ProviderWizardResult | undefined>((resolve) => {
    let settled = false;
    let instance: ReturnType<typeof render> | undefined;
    const finish = (value: ProviderWizardResult | undefined): void => {
      if (settled) return;
      settled = true;
      instance?.unmount();
      resolve(value);
    };
    instance = render(
      React.createElement(ProviderWizardModal, {
        ...(options.existing !== undefined ? { existing: options.existing } : {}),
        onSave: (result: ProviderWizardResult) => finish(result),
        onCancel: () => finish(undefined),
      }),
      {
        stdout: options.stdout ?? process.stdout,
        stdin: options.stdin ?? process.stdin,
        patchConsole: false,
      },
    );
  });
}
