import eslint from "@eslint/js";
import { createTypeScriptImportResolver } from "eslint-import-resolver-typescript";
import importX from "eslint-plugin-import-x";
import node from "eslint-plugin-n";
import globals from "globals";
import tseslint from "typescript-eslint";

const typescriptFiles = ["src/**/*.ts", "test/**/*.ts", "vitest.config.ts"];

export default tseslint.config(
    {
        ignores: [
            "coverage/**",
            "dist/**",
            "node_modules/**",
            "test/package/.tmp/**",
            "*.tgz",
        ],
    },
    {
        ...eslint.configs.recommended,
        languageOptions: {
            globals: globals.node,
        },
    },
    ...tseslint.configs.strictTypeChecked.map((config) => ({
        ...config,
        files: typescriptFiles,
    })),
    ...tseslint.configs.stylisticTypeChecked.map((config) => ({
        ...config,
        files: typescriptFiles,
    })),
    {
        rules: {
            "comma-dangle": ["error", "always-multiline"],
            "function-call-argument-newline": ["error", "consistent"],
            "max-len": ["error", { code: 120 }],
        },
    },
    {
        files: typescriptFiles,
        languageOptions: {
            parserOptions: {
                project: ["tsconfig.json", "test/tsconfig.json"],
                tsconfigRootDir: import.meta.dirname,
            },
        },
        plugins: {
            "import-x": importX,
            n: node,
        },
        settings: {
            "import-x/resolver-next": [
                createTypeScriptImportResolver({
                    noWarnOnMultipleProjects: true,
                    project: ["tsconfig.json", "test/tsconfig.json"],
                }),
            ],
        },
        rules: {
            ...importX.flatConfigs.recommended.rules,
            ...importX.flatConfigs.typescript.rules,
            ...node.configs["flat/recommended-module"].rules,
            "import-x/no-cycle": "error",
            "@typescript-eslint/consistent-type-imports": [
                "error",
                {
                    fixStyle: "separate-type-imports",
                    prefer: "type-imports",
                },
            ],
            "@typescript-eslint/no-floating-promises": "error",
            "@typescript-eslint/no-misused-promises": "error",
            "@typescript-eslint/no-shadow": "error",
            "no-restricted-imports": [
                "error",
                {
                    patterns: [
                        {
                            message: "Relative ESM imports must use the .js extension.",
                            regex: "^\\.{1,2}/(?!.*\\.js$).*$",
                        },
                    ],
                },
            ],
            "no-param-reassign": "error",
            "no-shadow": "off",
        },
    },
    {
        files: ["src/**/*.ts"],
        rules: {
            "no-console": "error",
        },
    },
);
