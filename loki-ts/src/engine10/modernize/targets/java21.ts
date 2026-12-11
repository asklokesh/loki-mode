// loki-ts/src/engine10/modernize/targets/java21.ts -- M-19: Java 8 to 21 strangler target
// (docs/v10/MODERNIZE.md section 8). Route status is the compiler release per module; the target
// module writes it into that module's Maven or Gradle build file.

export const JAVA_ROUTE_STATUSES = ["8", "21"] as const;
export type JavaRouteStatus = (typeof JAVA_ROUTE_STATUSES)[number];

