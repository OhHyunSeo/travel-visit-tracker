import { AuthError, sessionOwner, type Session } from './authClient';
import { RestoreClient, RestoreFileError } from './restoreSync';
import type { RestoredFile } from './restoreFile';
import type {
  RemotePhoto,
  RestoreState,
  RestoredPhotoFile,
  RestoredFileCondition,
} from '../storage/restore';
import type { RestoreRepository } from '../storage/restoreRepository';

export type RestoreConsent = { ownerId: string; token: string; attachment?: RestoredPhotoFile };
export type RestoreResult = {
  ownerId: string | null;
  downloaded: number;
  repaired: number;
  checked: number;
  pending: number;
  paused: boolean;
  needsLogin?: boolean;
  message: string;
};
export type RestoringRepository = { ownerId: string; restoration: RestoreRepository };
export class RestoreCoordinator {
  private inFlight: { consent: RestoreConsent; promise: Promise<RestoreResult> } | null = null;
  constructor(
    private currentSession: () => Session | null,
    private repositoryForOwner: (owner: string) => Promise<RestoringRepository>,
    private client: RestoreClient,
    private stageFile: (photo: RemotePhoto, bytes: Uint8Array) => Promise<RestoredFile>,
    private inspectFile: (candidate: RestoredPhotoFile) => Promise<RestoredFileCondition>,
    private isActive: () => boolean = () => true,
    private observeInterruption: (stop: () => void) => () => void = () => () => {},
  ) {}
  run(consent: RestoreConsent): Promise<RestoreResult> {
    const session = this.currentSession();
    const reject = (message: string) =>
      Promise.resolve({
        ownerId: null,
        downloaded: 0,
        repaired: 0,
        checked: 0,
        pending: 0,
        paused: true,
        message,
      });
    if (
      !session?.token ||
      session.token !== consent?.token ||
      sessionOwner(session) !== consent.ownerId
    )
      return reject('복원할 계정을 다시 확인해 주세요.');
    if (!this.isActive()) return reject('앱을 화면에 연 뒤 복원을 눌러 주세요.');
    if (this.inFlight)
      return !consent.attachment &&
        !this.inFlight.consent.attachment &&
        this.inFlight.consent.ownerId === consent.ownerId &&
        this.inFlight.consent.token === consent.token
        ? this.inFlight.promise
        : reject('앞선 복원이 끝난 뒤 다시 확인해 주세요.');
    const captured = { ...consent };
    if (consent.attachment)
      captured.attachment = { ...consent.attachment, photo: { ...consent.attachment.photo } };
    const promise = this.perform({ ...session, user: { ...session.user } }, captured);
    this.inFlight = { consent: captured, promise };
    const clear = () => {
      if (this.inFlight?.promise === promise) this.inFlight = null;
    };
    void promise.then(clear, clear);
    return promise;
  }
  private async perform(session: Session, consent: RestoreConsent): Promise<RestoreResult> {
    let interrupted = false,
      downloaded = 0,
      repaired = 0,
      checked = 0,
      pending = 0,
      unverifiedCopy = false,
      cleanupFailed = false;
    let repository: RestoreRepository | undefined;
    const stopObserving = this.observeInterruption(() => {
      interrupted = true;
    });
    const current = () => {
      const latest = this.currentSession();
      if (
        !this.isActive() ||
        !latest ||
        latest.token !== consent.token ||
        sessionOwner(latest) !== consent.ownerId
      )
        interrupted = true;
      return !interrupted;
    };
    const check = () => {
      if (!current()) throw new Error('restore interrupted');
    };
    const result = (message: string, paused = false): RestoreResult => ({
      ownerId: consent.ownerId,
      downloaded,
      repaired,
      checked,
      pending,
      paused,
      message:
        message +
        (unverifiedCopy && !paused
          ? ' 일부 사진의 백업 정보를 확인할 수 없어 해당 사본은 변경하지 않았습니다.'
          : '') +
        (cleanupFailed ? ' 이번 다운로드의 임시 파일 정리는 다시 확인해야 합니다.' : ''),
    });
    try {
      check();
      const account = await this.repositoryForOwner(consent.ownerId);
      check();
      if (account.ownerId !== consent.ownerId) throw new Error('wrong restore owner');
      repository = account.restoration;
      // Explicit, single-photo repair must never start a general account restore.
      if (consent.attachment) {
        const requested = consent.attachment;
        const candidate = await repository.uploadedAttachment(requested.photo.id);
        check();
        if (
          !candidate ||
          candidate.uri !== requested.uri ||
          JSON.stringify(candidate.photo) !== JSON.stringify(requested.photo)
        )
          return result('사진 또는 백업 정보가 바뀌었습니다. 사진을 다시 열어 주세요.');
        const condition = await this.inspectFile(candidate);
        check();
        checked++;
        if (condition === 'valid')
          return result('사진이 백업 사본과 일치합니다. 새로 받지 않았습니다.');
        const bytes = await this.client.download(session, candidate.photo);
        check();
        const file = await this.stageFile(candidate.photo, bytes);
        let keep = false;
        try {
          check();
          if ((await this.inspectFile(candidate)) !== condition)
            return result('파일 상태가 바뀌어 기존 사진을 유지했습니다.');
          check();
          try {
            keep = await repository.completeAttachment(candidate, file.uri, current);
          } catch (error) {
            // Preserve a committed file if the database response was interrupted.
            keep = true;
            keep = await repository.fileReferenced(file.uri);
            throw error;
          }
          check();
        } finally {
          try {
            await file.dispose(keep);
          } catch {
            cleanupFailed = true;
          }
        }
        if (!keep) return result('사진 연결이 바뀌어 복구를 중단했습니다.');
        downloaded = repaired = 1;
        return result('백업 사본으로 사진 한 장을 복구했습니다. 기존 파일은 그대로 두었습니다.');
      }
      await repository.beginListing(current);
      check();
      let state = await repository.state();
      check();
      let visitsRemain = true;
      // Persist the page and cursor together. A later run starts after the last committed page.
      for (let page = 0; page < 10; page++) {
        const data = await this.client.visits(session, state.visitCursor);
        check();
        await repository.saveVisits(state.visitCursor, data, current);
        check();
        state = { ...state, visitCursor: data.cursor };
        visitsRemain = data.hasMore;
        if (!data.hasMore) break;
      }
      let rewound = false;
      const initialVisitScan = state.visitScan;
      for (let batch = 0; batch < 10; batch++) {
        const applied = await repository.applyVisits(current);
        check();
        if (applied.unverifiedCopy) unverifiedCopy = true;
        if (!applied.seen) {
          if (rewound || initialVisitScan === 0) break;
          await repository.rewindVisits(current);
          rewound = true;
        } else if (rewound && applied.lastRevision >= initialVisitScan) break;
      }
      // Drain deletions before discovering/downloading photos, including after a restart.
      let photosRemain = false;
      const requestLimit = 20;
      let attempts = 0;
      let invalid = 0;
      let unchecked = 0;
      const seen = new Set<string>();
      if (!visitsRemain) {
        for (let page = 0; page < 10; page++) {
          const data = await this.client.photos(session, state.photoCursor);
          check();
          await repository.savePhotos(state.photoCursor, data, current);
          check();
          state = { ...state, photoCursor: data.cursor };
          photosRemain = data.hasMore;
          if (!data.hasMore) break;
        }
        {
          const seenChecks = new Set<string>();
          let wrapped = state.verifyScan === 0;
          while (seenChecks.size < 20) {
            const candidates = await repository.fileChecks(20 - seenChecks.size);
            check();
            if (!candidates.length) {
              if (wrapped) break;
              await repository.rewindFileChecks(current);
              wrapped = true;
              continue;
            }
            let repeated = false;
            for (const candidate of candidates) {
              const identity = candidate.photo.id + ':' + candidate.uri;
              if (seenChecks.has(identity)) {
                repeated = true;
                break;
              }
              seenChecks.add(identity);
              const condition = await this.inspectFile(candidate);
              check();
              if (await repository.recordFileCheck(candidate, condition, current)) checked++;
              check();
            }
            if (repeated) break;
          }
        }
        let wrapped = state.photoScan === 0,
          scanned = 0;
        scan: while (scanned < 1000 && attempts < requestLimit) {
          const photos = await repository.nextPhotos();
          check();
          if (!photos.length) {
            if (wrapped) break;
            await repository.rewindPhotos(current);
            wrapped = true;
            continue;
          }
          for (const photo of photos) {
            if (seen.has(photo.id) || scanned >= 1000 || attempts >= requestLimit) break scan;
            seen.add(photo.id);
            scanned++;
            const disposition = await repository.photoDisposition(photo, current);
            check();
            if (disposition.kind !== 'download') continue;
            let file: RestoredFile | undefined,
              keep = false;
            try {
              attempts++;
              let bytes: Uint8Array;
              try {
                bytes = await this.client.download(session, photo);
              } catch (error) {
                if (!(error instanceof AuthError && error.status === 404)) throw error;
                check();
                await repository.blockPhoto(photo, current, 'serverMissing');
                check();
                continue;
              }
              check();
              file = await this.stageFile(photo, bytes);
              check();
              keep = await repository.completePhoto(photo, file.uri, current);
              if (keep) {
                downloaded++;
                if (disposition.replaceUri !== null) repaired++;
              }
              check();
            } catch (error) {
              // A commit may have succeeded even if its response was lost. Preserve on uncertainty.
              if (file) {
                try {
                  keep = await repository.fileReferenced(file.uri);
                } catch {
                  keep = true;
                }
              }
              check();
              if (error instanceof RestoreFileError && error.reason === 'invalid') {
                await repository.blockPhoto(photo, current);
                invalid++;
                continue;
              }
              throw error;
            } finally {
              if (file) {
                try {
                  await file.dispose(keep);
                } catch {
                  cleanupFailed = true;
                }
              }
            }
          }
        }
      }
      const final: RestoreState = await repository.state();
      check();
      pending = final.pendingPhotos + final.pendingVisits;
      unchecked = final.uncheckedPhotos;
      const { heldPhotoIds, missingOnServer, pendingPhotos, blockedPhotos } = final;
      if (pending || visitsRemain || photosRemain || unchecked || invalid) {
        const messages = [`사진 ${downloaded}장을 저장했습니다.`];
        if (invalid)
          messages.push(`사진 ${invalid}장은 서버 정보와 맞지 않아 저장하지 않았습니다.`);
        if (missingOnServer)
          messages.push(`서버에서 찾지 못한 사진 ${missingOnServer}장은 복원 대기에 남겼습니다.`);
        // A failed request can leave the queue during this run if its visit is deleted.
        const previousInvalid = final.invalidPhotoIds.filter((id) => !seen.has(id)).length;
        if (previousInvalid)
          messages.push(
            `이전에 서버 정보와 맞지 않았던 사진 ${previousInvalid}장은 이번에 다시 요청하지 못했습니다.`,
          );
        const deferred = pendingPhotos - blockedPhotos - missingOnServer;
        if (attempts === requestLimit && (deferred > 0 || previousInvalid)) {
          const remaining = deferred > 0 ? `이번에 요청하지 않은 사진 ${deferred}장은 ` : '';
          messages.push(
            `원본 요청 ${requestLimit}회 한도에 도달했습니다. ${remaining}‘기록 복원하기’를 다시 눌러 이어받으세요.`,
          );
        } else if (invalid || previousInvalid || missingOnServer)
          messages.push('나중에 ‘기록 복원하기’를 다시 눌러 주세요.');
        else if (pending && !heldPhotoIds.length)
          messages.push('보내지 않은 변경이나 겹치는 기록을 확인한 뒤 다시 복원을 눌러 주세요.');
        if (heldPhotoIds.length)
          messages.push(
            `서버에서 삭제된 방문에 전송 대기 사진 ${heldPhotoIds.length}장이 있어 이 기기의 방문과 사진을 보관했습니다.`,
          );
        else if (pending) messages.push(`남은 복원 대기 ${pending}건은 보관 중입니다.`);
        if (visitsRemain || photosRemain) messages.push('서버 목록도 다음 실행에서 이어받습니다.');
        if (unchecked) messages.push(`이전에 받은 사진 ${unchecked}개는 다음 실행에서 점검합니다.`);
        return result(messages.join(' '));
      }
      return result(
        `서버의 방문과 이전 다운로드 ${checked}개를 점검하고 사진 ${downloaded}개를 받았습니다.${repaired ? ` 이 중 ${repaired}개는 없거나 손상된 다운로드를 새 사본으로 복구했습니다.` : ''} 기존 파일은 보관했습니다.`,
      );
    } catch (error) {
      if (repository) {
        try {
          const state = await repository.state();
          pending = state.pendingPhotos + state.pendingVisits;
        } catch {
          /* Keep the last known count. */
        }
      }
      if (current() && error instanceof AuthError && error.status === 401)
        return { ...result(error.message), needsLogin: true };
      return !current()
        ? result(
            '계정이나 화면 상태가 바뀌어 복원을 멈췄습니다. 대기 작업을 보관했으며 복원을 다시 눌러 이어받을 수 있습니다.',
            true,
          )
        : result(
            error instanceof AuthError
              ? error.message
              : error instanceof RestoreFileError
                ? error.message
                : '복원을 마치지 못했습니다. 기존 기록과 복원 대기를 보관했습니다. 다시 눌러 이어받을 수 있습니다.',
          );
    } finally {
      stopObserving();
    }
  }
}
