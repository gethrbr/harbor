/** Types for dev-name.mjs, so the test imports it typed. */
export declare const DEV_NAME: string;
export declare const DEV_PLIST: string;
export declare function nameDevApp(plist?: string, options?: { allowOutside?: boolean }): string[];
export declare const DEV_USAGE: Record<string, string>;
export declare function describeDevDictation(plist?: string, options?: { allowOutside?: boolean }): string[];
