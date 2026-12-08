export declare const PAYOUT_COUNTRIES: [string, string][];
export declare const PLATFORM_COUNTRY: string;
export declare function payoutCountrySupported(country: string): boolean;
export declare function payoutAccountConfiguration(country: string): Record<string, unknown>;
