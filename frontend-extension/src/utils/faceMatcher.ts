/**
 * WealthIQ Face Recognition Client
 * Interacts with the Python facial recognition backend powered by the dlib ResNet-34
 * 128-dimensional deep metric embeddings microservice.
 * Security policy: all verification and enrollment calls FAIL CLOSED when the backend is unavailable.
 */
import { authFetch } from "./authClient";

export interface FaceVerificationResult {
  similarity: number;
  isMatch: boolean;
  advice: string;
  distance?: number;
  engine?: string;
}

export interface UserVerificationResult {
  similarity: number;
  isMatch: boolean;
  advice: string;
  username?: string;
  distance?: number;
  pinMatched?: boolean;
}

export interface BiometricServerLoginResult {
  valid: boolean;
  token?: string;
  expiresAt?: number;
  role?: "user" | "admin";
  user?: any;
  similarity?: number;
  distance?: number;
  message: string;
}

/**
 * Authenticates a live biometric frame directly through the Node server gateway
 * (/api/auth/biometric-login), which verifies the frame via Python dlib ResNet-34
 * and issues a signed HMAC-SHA256 session token on match.
 */
export async function biometricLoginWithServer(photoB64: string): Promise<BiometricServerLoginResult> {
  try {
    const res = await fetch("/api/auth/biometric-login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ photo_b64: photoB64 }),
    });
    const data = await res.json();
    return {
      valid: Boolean(res.ok && data.valid && data.token),
      token: data.token,
      expiresAt: data.expiresAt,
      role: data.role,
      user: data.user,
      similarity: data.similarity,
      distance: data.distance,
      message: data.message || (res.ok ? "Biometric login verified." : "Biometric verification failed."),
    };
  } catch {
    return {
      valid: false,
      message: "Biometric recognition service is offline (fail-closed). Please sign in with your 4-digit Remote PIN.",
    };
  }
}

/**
 * Compares two images using the face_recognition engine.
 * Returns similarity percentage (0 - 100).
 */
export async function compareFacePhotos(photoA: string, photoB: string): Promise<number> {
  const result = await verifyFaceDetailed(photoA, photoB);
  return result.similarity;
}

/**
 * Detailed 1-to-1 face comparison against reference face photo (fail-closed).
 */
export async function verifyFaceDetailed(photoA: string, photoB: string): Promise<FaceVerificationResult> {
  if (!photoA || !photoB) {
    return {
      similarity: 0,
      isMatch: false,
      advice: "Both reference photo and camera frame are required."
    };
  }

  const cleanA = photoA.trim();
  const cleanB = photoB.trim();

  try {
    const response = await fetch("/api/face/verify", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        photo1_b64: cleanA,
        photo2_b64: cleanB
      })
    });

    if (response.ok) {
      const data = await response.json();
      return {
        similarity: typeof data.similarity === "number" ? data.similarity : 0,
        isMatch: Boolean(data.is_match),
        advice: data.advice || (data.is_match ? "Facial vectors matched successfully." : "Faces do not match closely enough."),
        distance: data.distance,
        engine: data.engine || "dlib_deep_metric_resnet34"
      };
    } else {
      const errText = await response.text();
      console.warn("[FaceMatcher] Python backend response warning:", errText);
    }
  } catch (err) {
    console.warn("[FaceMatcher] Failed to reach Python backend:", err);
  }

  // Fail closed when biometric inference service is unavailable
  return {
    similarity: 0,
    isMatch: false,
    advice: "Biometric verification service is unavailable. Please authenticate with your 4-digit Remote PIN.",
    engine: "backend_unavailable"
  };
}

/**
 * Verifies live camera frame directly against registered user profiles in user_database.pkl
 * (e.g. 'Ofentse' multi-angle pose encodings)
 */
export async function verifyUserAgainstDatabase(
  username: string,
  photoB64: string,
  pin?: string
): Promise<UserVerificationResult> {
  try {
    const response = await fetch("/api/face/verify-user", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        username,
        photo_b64: photoB64,
        pin: pin || undefined
      })
    });

    if (response.ok) {
      const data = await response.json();
      return {
        similarity: data.similarity ?? 0,
        isMatch: Boolean(data.is_match),
        advice: data.advice || "",
        username: data.username,
        distance: data.distance,
        pinMatched: data.pin_matched
      };
    }
  } catch (e) {
    console.warn("[FaceMatcher] Database verification error:", e);
  }

  return {
    similarity: 0,
    isMatch: false,
    advice: "Could not verify against biometric database."
  };
}

export interface AutoDetectResult {
  detected: boolean;
  identified: boolean;
  username: string | null;
  similarity: number;
  isMatch: boolean;
  advice: string;
  pinRequired?: boolean;
  pinMatched?: boolean | null;
  distance?: number;
}

/**
 * Automatically detects and identifies any registered user from user_database.pkl
 * (just like the submit module's live_camera.py)
 */
export async function autoDetectUser(photoB64: string, pin?: string): Promise<AutoDetectResult> {
  try {
    const response = await fetch("/api/face/identify", {
      method: "POST",
      headers: {
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        photo_b64: photoB64,
        pin: pin || undefined
      })
    });

    if (response.ok) {
      const data = await response.json();
      return {
        detected: Boolean(data.detected),
        identified: Boolean(data.identified),
        username: data.username,
        similarity: data.similarity ?? 0,
        isMatch: Boolean(data.is_match),
        advice: data.advice || "",
        pinRequired: data.pin_required,
        pinMatched: data.pin_matched,
        distance: data.distance
      };
    }
  } catch (e) {
    console.warn("[FaceMatcher] Auto-detect error:", e);
  }

  return {
    detected: false,
    identified: false,
    username: null,
    similarity: 0,
    isMatch: false,
    advice: "Biometric service offline or unreachable."
  };
}

/**
 * Retrieves the list of enrolled biometric users from user_database.pkl
 */
export async function getRegisteredBiometricUsers(): Promise<string[]> {
  try {
    const res = await fetch("/api/face/users");
    if (res.ok) {
      const data = await res.json();
      return (data.users || []).map((u: any) => u.username);
    }
  } catch (e) {
    console.warn("[FaceMatcher] Could not fetch enrolled users:", e);
  }
  return ["Ofentse", "Refilwe Keketsi", "Kamogelo Bantsheng"];
}

export interface ModelsStatusResult {
  status: string;
  timestamp?: string;
  biometric_face_model?: {
    name: string;
    type: string;
    status: string;
    registered_users: string[];
    users_count: number;
    threshold: number;
  };
  cnn_image_classifiers?: {
    name: string;
    architectures: string[];
    dataset: string;
    status: string;
  };
  financial_ai?: {
    name: string;
    status: string;
  };
}

/**
 * Fetches status of all loaded models across WealthIQ (Biometric, CNN, Gemini AI)
 */
export async function getModelsStatus(): Promise<ModelsStatusResult | null> {
  try {
    const res = await fetch("/api/models/status");
    if (res.ok) {
      return await res.json();
    }
  } catch (e) {
    console.warn("[FaceMatcher] Failed to query models status:", e);
  }
  return null;
}

export interface ClassifyResult {
  model: string;
  prediction: string;
  success: boolean;
}

/**
 * Runs classification using PyTorch pretrained CNN model (resnet, alexnet, vgg)
 */
export async function classifyImageWithModel(photoB64: string, modelName = "resnet"): Promise<ClassifyResult | null> {
  try {
    const res = await fetch("/api/classify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        photo_b64: photoB64,
        model_name: modelName
      })
    });
    if (res.ok) {
      return await res.json();
    }
  } catch (e) {
    console.warn("[FaceMatcher] Failed to run image classification:", e);
  }
  return null;
}

export interface FaceEnrollmentValidationResult {
  valid: boolean;
  faceDetected: boolean;
  facesCount: number;
  embeddingDim?: number;
  advice: string;
  similarity?: number;
  distance?: number;
  existingMatch?: string | null;
  engine?: string;
}

/**
 * Validates a captured or uploaded photo using the facial recognition model (dlib ResNet-34)
 * before approving biometric enrollment. Ensures face is present, singular, and clear.
 */
export async function validateFaceForEnrollment(
  photoB64: string,
  username?: string
): Promise<FaceEnrollmentValidationResult> {
  if (!photoB64 || photoB64.trim() === "") {
    return {
      valid: false,
      faceDetected: false,
      facesCount: 0,
      advice: "Please capture or upload a photo to evaluate."
    };
  }

  try {
    const res = await fetch("/api/face/validate-enrollment", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        photo_b64: photoB64,
        username: username || undefined
      })
    });

    if (res.ok) {
      const data = await res.json();
      return {
        valid: Boolean(data.valid),
        faceDetected: Boolean(data.face_detected),
        facesCount: typeof data.faces_count === "number" ? data.faces_count : (data.face_detected ? 1 : 0),
        embeddingDim: data.embedding_dim || 128,
        advice: data.advice || (data.valid ? "Facial structure verified by Deep Metric AI model." : "Please center your face."),
        similarity: data.similarity,
        distance: data.distance,
        existingMatch: data.existing_match,
        engine: data.engine || "dlib_deep_metric_resnet34"
      };
    }
  } catch (err) {
    console.warn("[FaceMatcher] validateFaceForEnrollment backend notice:", err);
  }

  // Fail closed when the facial recognition engine is offline (never approve unverified images)
  return {
    valid: false,
    faceDetected: false,
    facesCount: 0,
    embeddingDim: 128,
    advice: "Biometric enrollment engine is currently offline. Start the Python CV backend (port 8000) before enrolling a face template.",
    similarity: 0,
    engine: "backend_unavailable"
  };
}

export interface FaceBoundingBox {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface FaceTrackResult {
  faceDetected: boolean;
  facesCount: number;
  inPlace: boolean;
  status:
    | "no_face"
    | "multiple_faces"
    | "too_dark"
    | "glare"
    | "too_far"
    | "too_close"
    | "off_center"
    | "blurry"
    | "no_landmarks"
    | "in_place"
    | "offline";
  lighting: "dim" | "harsh" | "good";
  distanceStatus: "none" | "too_far" | "too_close" | "good";
  brightness?: number;
  box: FaceBoundingBox | null;
  identified: boolean;
  username: string | null;
  distance?: number;
  similarity?: number;
  coachingHint?: string | null;
  advice: string;
  liveness?: {
    isLive: boolean;
    blinkDetected: boolean;
    blinkCount?: number;
    ear: number;
    liveTexture: boolean;
  };
}

/**
 * Tracks a live camera frame for face placement, distance, lighting, centering,
 * and strict Euclidean biometric matching (matching submit-5b6d638a-3059-4128-a8f1-8fc2c40ebc38).
 */
export async function trackLiveFaceFrame(
  photoB64: string,
  mode: "verify" | "enroll" = "verify",
  targetUsername?: string
): Promise<FaceTrackResult> {
  try {
    const res = await fetch("/api/face/track-frame", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        photo_b64: photoB64,
        mode,
        target_username: targetUsername || undefined
      })
    });

    if (res.ok) {
      const data = await res.json();
      return {
        faceDetected: Boolean(data.face_detected),
        facesCount: typeof data.faces_count === "number" ? data.faces_count : 0,
        inPlace: Boolean(data.in_place),
        status: data.status || "no_face",
        lighting: data.lighting || "good",
        distanceStatus: data.distance_status || "none",
        brightness: data.brightness,
        box: data.box || null,
        identified: Boolean(data.identified),
        username: data.username || null,
        distance: data.distance,
        similarity: data.similarity,
        coachingHint: data.coaching_hint || null,
        advice: data.advice || "Position your face inside the frame.",
        liveness: data.liveness ? {
          isLive: Boolean(data.liveness.is_live),
          blinkDetected: Boolean(data.liveness.blink_detected),
          ear: typeof data.liveness.ear === "number" ? data.liveness.ear : 0.3,
          liveTexture: Boolean(data.liveness.live_texture)
        } : undefined
      };
    }
  } catch (err) {
    console.warn("[FaceMatcher] trackLiveFaceFrame notice:", err);
  }

  return {
    faceDetected: false,
    facesCount: 0,
    inPlace: false,
    status: "offline",
    lighting: "good",
    distanceStatus: "none",
    box: null,
    identified: false,
    username: null,
    advice: "Connecting to biometric face tracker..."
  };
}

/**
 * Enrolls a user's face encodings and PIN into the biometric model database
 */
export async function enrollBiometricUser(
  username: string,
  pin: string,
  photoB64: string,
  extraPhotos?: string[]
): Promise<{ success: boolean; message: string; encodingsCount?: number }> {
  try {
    const allPhotos = extraPhotos && extraPhotos.length > 0
      ? Array.from(new Set([photoB64, ...extraPhotos]))
      : [photoB64];

    const res = await authFetch("/api/face/enroll", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        username,
        pin,
        photo_b64: photoB64,
        photos_b64: allPhotos
      })
    });

    if (res.ok) {
      const data = await res.json();
      return {
        success: true,
        message: data.message || `Successfully enrolled biometric profile for ${username}`,
        encodingsCount: data.encodings_count
      };
    } else {
      const err = await res.text();
      return {
        success: false,
        message: `Biometric enrollment failed: ${err}`
      };
    }
  } catch (err: any) {
    console.warn("[FaceMatcher] enrollBiometricUser notice:", err);
    return {
      success: false,
      message: "Biometric enrollment failed: facial recognition backend is offline."
    };
  }
}



