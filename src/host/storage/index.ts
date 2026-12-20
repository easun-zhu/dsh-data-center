/** Storage behind the Domain: the spec and its repository implementations. Wired by the Host entry. */
export { dataCenterSpec, openDataCenterDomain, type DataCenterDomain, type DiagnosticRecord, type KvTableLike } from './spec.ts'
export {
  DomainConnectionStore, DomainHistoryStore, DomainPolicyRepository, DomainPreferences, DomainSessionBindingStore, DshCredentialResolver,
  type CredentialServiceLike,
} from './repositories.ts'
