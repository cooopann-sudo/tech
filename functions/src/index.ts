import { setGlobalOptions } from "firebase-functions/v2";
import { REGION } from "./config";

setGlobalOptions({ region: REGION, maxInstances: 10 });

export {
  registerWithCode,
  requestApproval,
  joinGroupWithCode,
  getMyStatus,
  acceptLocationConsent,
  withdrawLocationConsent,
  getShareSchedule,
  setShareSchedule,
  getMyGroups,
  leaveGroup,
  blockMember,
  getMyProvisionHistory,
  deleteMyAccount,
} from "./api/user";

export { startSharing, stopSharing, updateLocation, getGroupLocations, getMySharingState } from "./api/sharing";

export {
  adminGetDashboard,
  adminListUsers,
  adminApproveUser,
  adminRejectUser,
  adminSuspendUser,
  adminDeleteUser,
  adminListGroups,
  adminCreateGroup,
  adminSetGroupStatus,
  adminSetMembership,
  adminIssueCode,
  adminListCodes,
  adminRevokeCode,
  adminSetAccessMode,
  adminListDeletionRequests,
  adminResolveDeletionRequest,
  adminListAudit,
  adminSetAdminRole,
} from "./api/admin";

export { requestAccountDeletion } from "./api/publicDeletion";
export { cleanupExpiredLocations } from "./jobs/cleanup";
