import { onRequest } from "firebase-functions/v2/https";
import { logger } from "firebase-functions";
import { db, FieldValue } from "../lib/db";
import { COL, POLICY, REGION, HASH_PEPPER } from "../config";
import { consumeRateLimit, clientIp } from "../lib/guard";
import { hmac } from "../lib/crypto";
import { normalizeDisplayName, normalizePhone, maskPhone, InputError } from "../lib/validation";

/**
 * 공개 웹 계정 삭제 요청 (Google Play 계정 삭제 정책, 명세서 12.6 / 13.4).
 * SMS 인증이 없으므로 요청만 접수하고, 관리자가 확인 후 삭제한다.
 * POST JSON { displayName, phone }
 */
export const requestAccountDeletion = onRequest(
  { region: REGION, secrets: [HASH_PEPPER], cors: true },
  async (req, res) => {
    if (req.method === "OPTIONS") {
      res.status(204).send("");
      return;
    }
    if (req.method !== "POST") {
      res.status(405).json({ ok: false, message: "POST only" });
      return;
    }
    try {
      const pepper = HASH_PEPPER.value();
      const ipKey = hmac(pepper, "ip", clientIp({ rawRequest: req })).slice(0, 32);
      await consumeRateLimit(`del_ip_${ipKey}`, POLICY.DELETION_FORM_PER_IP.limit, POLICY.DELETION_FORM_PER_IP.windowMs);
      const body = typeof req.body === "object" && req.body ? req.body : {};
      const displayName = normalizeDisplayName(body.displayName);
      const phone = normalizePhone(body.phone);
      const phoneHash = hmac(pepper, "phone", phone);
      const idx = await db.collection(COL.phoneIndex).doc(phoneHash).get();
      await db.collection(COL.deletionRequests).add({
        displayName,
        phoneMasked: maskPhone(phone),
        phoneHash,
        matchedUid: idx.exists ? idx.data()!.uid : null,
        status: "PENDING",
        createdAt: FieldValue.serverTimestamp(),
      });
      // 계정 존재 여부는 응답으로 알려주지 않는다 (연락처 존재 확인 악용 방지)
      res.json({ ok: true, message: "삭제 요청이 접수되었습니다. 확인 후 처리 결과를 안내드립니다." });
    } catch (e) {
      const msg =
        e instanceof InputError
          ? e.message
          : (e as { code?: string })?.code === "resource-exhausted"
            ? "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요."
            : "요청을 처리하지 못했습니다.";
      if (!(e instanceof InputError)) logger.warn("deletion request failed", { error: (e as Error)?.message });
      res.status(400).json({ ok: false, message: msg });
    }
  },
);
