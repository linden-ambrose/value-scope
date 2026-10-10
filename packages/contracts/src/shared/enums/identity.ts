// Identity enums (data-contracts.md sections 3 and 5). Arrays are the single runtime definition; types derive from them.
export const MARKETPLACES = ["US"] as const;
export type Marketplace = (typeof MARKETPLACES)[number];

export const IDENTITY_KINDS = ["asin", "url", "raw", "unidentified"] as const;
export type IdentityKind = (typeof IDENTITY_KINDS)[number];

export const IDENTITY_CONFIDENCES = ["high", "medium", "low"] as const;
export type IdentityConfidence = (typeof IDENTITY_CONFIDENCES)[number];

export const ASIN_SOURCES = ["record_field", "url_path"] as const;
export type AsinSource = (typeof ASIN_SOURCES)[number];

export const AVAILABILITY_STATES = ["in_stock", "out_of_stock", "limited", "unknown"] as const;
export type AvailabilityState = (typeof AVAILABILITY_STATES)[number];

export const UNITS = ["mg", "g", "kg", "oz", "lb", "ml", "l", "fl_oz", "cup", "tbsp", "tsp", "pt", "qt", "gal", "piece"] as const;
export type Unit = (typeof UNITS)[number];

export const MASS_UNITS = ["mg", "g", "kg", "oz", "lb"] as const satisfies readonly Unit[];
export type MassUnit = (typeof MASS_UNITS)[number];

export const VOLUME_UNITS = ["ml", "l", "fl_oz", "cup", "tbsp", "tsp", "pt", "qt", "gal"] as const satisfies readonly Unit[];
export type VolumeUnit = (typeof VOLUME_UNITS)[number];
