// Quantity (data-contracts.md section 5). SHARED.
import type { Unit } from "./enums/identity";

export interface Quantity {
  readonly value: number; // finite and > 0
  readonly unit: Unit;
}
