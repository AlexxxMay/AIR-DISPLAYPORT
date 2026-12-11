/**
 * Android entry point.
 *
 * Order is enforced by module structure rather than by call order:
 *   android-env  -> installs window.air (leaf module, no panel imports)
 *   ./app        -> the shared panel, which needs window.air at boot
 *   bridge       -> post-boot tweaks (CSS classes, back button, notifications)
 */
import "./android-env";
import "./app";
import { applyAndroidAdaptations, markAndroidPlatform } from "./bridge";

markAndroidPlatform();
applyAndroidAdaptations();
