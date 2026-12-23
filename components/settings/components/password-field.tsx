"use client";

import type { Control } from "react-hook-form";
import { Eye, EyeOff } from "lucide-react";
import { FormControl, FormField, FormItem, FormMessage } from "@/components/ui/form";
import { FieldInput, FieldLabel } from "./field";

export type PasswordFieldName = "currentPassword" | "newPassword" | "confirmPassword";
export type PasswordFormValues = Record<PasswordFieldName, string>;

interface PasswordFieldProps {
    control: Control<PasswordFormValues>;
    name: PasswordFieldName;
    label: string;
    placeholder: string;
    visible: boolean;
    onToggle: (name: PasswordFieldName) => void;
}

/** Kept at module scope: recreating this component on each keystroke remounts the input and drops focus. */
export default function PasswordField({ control, name, label, placeholder, visible, onToggle }: PasswordFieldProps) {
    return (
        <FormField control={control} name={name} render={({ field, fieldState }) => (
            <FormItem className="space-y-0">
                <FieldLabel required htmlFor={name}>{label}</FieldLabel>
                <div className="relative">
                    <FormControl>
                        <FieldInput
                            {...field}
                            id={name}
                            type={visible ? "text" : "password"}
                            autoComplete={name === "currentPassword" ? "current-password" : "new-password"}
                            placeholder={placeholder}
                            error={!!fieldState.error}
                            style={{ paddingRight: "2.5rem" }}
                        />
                    </FormControl>
                    <button
                        type="button"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => onToggle(name)}
                        aria-label={`${visible ? "Hide" : "Show"} ${label.toLowerCase()}`}
                        aria-pressed={visible}
                        className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-400 hover:text-gray-600 transition-colors"
                    >
                        {visible ? <EyeOff size={14} /> : <Eye size={14} />}
                    </button>
                </div>
                <FormMessage className="text-[10px] text-red-500 font-semibold mt-1" />
            </FormItem>
        )} />
    );
}
