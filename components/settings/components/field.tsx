"use client";

import React from "react";

export function FieldLabel({ children, required, htmlFor }: {
    children: React.ReactNode;
    required?: boolean;
    htmlFor?: string;
}) {
    const className = "text-[10px] font-black uppercase tracking-widest text-gray-400 mb-1.5";
    const content = <>{children}{required && <span className="text-red-500 ml-0.5">*</span>}</>;
    return htmlFor
        ? <label htmlFor={htmlFor} className={`block ${className}`}>{content}</label>
        : <p className={className}>{content}</p>;
}

export const FieldInput = React.forwardRef<HTMLInputElement, React.InputHTMLAttributes<HTMLInputElement> & { error?: boolean }>(
    function FieldInput({ error, ...props }, ref) {
        return (
            <input
                {...props}
                ref={ref}
                className={`w-full h-10 px-4 rounded-xl border bg-gray-50 text-sm font-medium text-gray-900
                    placeholder:text-gray-300 transition-all
                    focus:outline-none focus:ring-2 focus:ring-blue-400/25 focus:border-blue-400 focus:bg-white
                    hover:border-gray-300 hover:bg-white
                    disabled:opacity-50 disabled:cursor-not-allowed
                    ${error ? "border-red-300 bg-red-50 focus:ring-red-400/25 focus:border-red-400" : "border-gray-200"}`}
            />
        );
    }
);
