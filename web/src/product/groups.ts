// Presentation groups for the product nutrient table, keyed by registry nutrient id. Unknown ids fall into "other".
export type GroupId = "macros" | "fats" | "vitamins" | "minerals" | "other";
export const GROUPS: readonly { readonly id: GroupId; readonly label: string }[] = [
  { id: "macros", label: "Energy and macronutrients" },
  { id: "fats", label: "Fats" },
  { id: "vitamins", label: "Vitamins" },
  { id: "minerals", label: "Minerals" },
  { id: "other", label: "Other" },
];
const MAP: Readonly<Record<string, GroupId>> = {
  energy: "macros", protein: "macros", carbohydrate: "macros", sugar: "macros", added_sugar: "macros", fiber: "macros",
  soluble_fiber: "macros", insoluble_fiber: "macros", sugar_alcohol: "macros",
  fat: "fats", saturated_fat: "fats", trans_fat: "fats", polyunsaturated_fat: "fats", monounsaturated_fat: "fats",
  cholesterol: "fats", epa: "fats", dha: "fats",
  vitamin_a: "vitamins", vitamin_c: "vitamins", vitamin_d: "vitamins", vitamin_e: "vitamins", vitamin_k: "vitamins",
  vitamin_b6: "vitamins", vitamin_b12: "vitamins", thiamin: "vitamins", riboflavin: "vitamins", niacin: "vitamins",
  folate: "vitamins", pantothenic_acid: "vitamins", biotin: "vitamins", choline: "vitamins",
  sodium: "minerals", potassium: "minerals", magnesium: "minerals", calcium: "minerals", iron: "minerals", zinc: "minerals",
  phosphorus: "minerals", iodine: "minerals", selenium: "minerals", chromium: "minerals", molybdenum: "minerals",
  copper: "minerals", manganese: "minerals", chloride: "minerals",
};
export function groupOf(key: string): GroupId {
  return Object.prototype.hasOwnProperty.call(MAP, key) ? (MAP[key] as GroupId) : "other";
}
