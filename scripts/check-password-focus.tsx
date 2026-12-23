import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import React, { act, useState } from "react";
import { JSDOM } from "jsdom";
import type { PasswordFieldName } from "../components/settings/components/password-field.tsx";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost" });
for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Node: dom.window.Node,
    Event: dom.window.Event,
    MouseEvent: dom.window.MouseEvent,
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
})) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

const { createRoot } = await import("react-dom/client");
const { useForm, useWatch } = await import("react-hook-form");
const { Form } = await import("../components/ui/form.tsx");
const { default: PasswordField } = await import("../components/settings/components/password-field.tsx");

function Harness() {
    const form = useForm({ defaultValues: { currentPassword: "", newPassword: "", confirmPassword: "" } });
    const values = useWatch({ control: form.control, name: ["currentPassword", "newPassword", "confirmPassword"] });
    const [visible, setVisible] = useState<Partial<Record<PasswordFieldName, boolean>>>({});
    const toggle = (name: PasswordFieldName) => setVisible((previous) => ({ ...previous, [name]: !previous[name] }));
    return (
        <Form {...form}>
            <form>
                <PasswordField control={form.control} name="currentPassword" label="Current Password" placeholder="Current password" visible={!!visible.currentPassword} onToggle={toggle} />
                <PasswordField control={form.control} name="newPassword" label="New Password" placeholder="Min. 8 characters" visible={!!visible.newPassword} onToggle={toggle} />
                <PasswordField control={form.control} name="confirmPassword" label="Confirm Password" placeholder="Repeat new password" visible={!!visible.confirmPassword} onToggle={toggle} />
                <output data-testid="watched">{values.join("|")}</output>
            </form>
        </Form>
    );
}

const root = createRoot(document.getElementById("root")!);
await act(async () => { root.render(<Harness />); });

function typeInto(input: HTMLInputElement, text: string) {
    const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
    for (const char of text) {
        act(() => {
            setter.call(input, input.value + char);
            input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
        });
        assert.equal(document.activeElement, input, `${input.id} must retain focus after each character`);
        assert.equal(document.getElementById(input.id), input, `${input.id} must not be remounted`);
    }
}

try {
    for (const [id, value, autocomplete] of [
        ["currentPassword", "OldPass1!", "current-password"],
        ["newPassword", "NewPass2!", "new-password"],
        ["confirmPassword", "NewPass2!", "new-password"],
    ]) {
        const input = document.getElementById(id) as HTMLInputElement;
        assert.ok(input, `${id} exists`);
        assert.equal(input.autocomplete, autocomplete);
        act(() => input.focus());
        typeInto(input, value);
        assert.equal(input.value, value);
    }

    const newPassword = document.getElementById("newPassword") as HTMLInputElement;
    const toggle = document.querySelector('button[aria-label="Show new password"]') as HTMLButtonElement;
    assert.ok(toggle);
    act(() => newPassword.focus());
    let allowed: boolean = true;
    act(() => { allowed = toggle.dispatchEvent(new dom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true })); });
    assert.equal(allowed, false, "the eye button must not steal focus on mouse down");
    act(() => toggle.click());
    assert.equal(newPassword.type, "text");
    assert.equal(document.activeElement, newPassword);
    act(() => toggle.click());
    assert.equal(newPassword.type, "password");
    assert.equal(document.activeElement, newPassword);
    assert.equal(document.querySelector('[data-testid="watched"]')?.textContent, "OldPass1!|NewPass2!|NewPass2!");

    const settings = await readFile(new URL("../components/settings/index.tsx", import.meta.url), "utf8");
    assert.match(settings, /import PasswordField[^;]+from ["']\.\/components\/password-field["']/);
    assert.doesNotMatch(settings, /\b(?:const|function)\s+PasswordField\b/, "the settings page must not recreate the field component");
    console.log("✓ All password fields retain focus and DOM identity on every keystroke; visibility toggles preserve focus.");
} finally {
    await act(async () => root.unmount());
    dom.window.close();
}
