/** Workspace environment selector and the WSL Linux-directory picker. */

import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button, IconChevronsUpDownOutlineRegular, Menu, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type {
  WslDirectoryListing, WorkspaceView,
} from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { WorkspaceBrowserProps } from '../contract/slots.ts'
import type { WslEnvironmentSnapshot } from '../wsl-environment.ts'
import css from './WorkspaceBrowser.module.css'

/** Props of the compact environment dropdown in the Workspace header area. */
export interface WslEnvironmentSelectorProps {
  readonly environment: WslEnvironmentSnapshot
  readonly t: WorkspaceBrowserProps['t']
  readonly onSelect: (id: string) => Promise<void>
  readonly onAddWsl: () => void
  readonly onRefresh: () => Promise<void>
}

/** Decode the distribution name from a remembered WSL environment id. */
function distroFromEnvironmentId(id: string | undefined): string | undefined {
  if (id === undefined || !id.startsWith('wsl:')) return undefined
  try {
    return decodeURIComponent(id.slice(4))
  } catch {
    return undefined
  }
}

/**
 * The sidebar's global environment dropdown. It only lists environments the
 * Host reported as available; the actual choice is persisted by the Host.
 */
export function WslEnvironmentSelector({
  environment, t, onSelect, onAddWsl, onRefresh,
}: WslEnvironmentSelectorProps) {
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string>()
  const current = environment.environments.find(option => option.id === environment.activeId)
  const currentLabel = current?.kind === 'wsl' && current.distro !== undefined
    ? `WSL · ${current.distro}`
    : t('env.local')
  const fallbackDistro = distroFromEnvironmentId(environment.fallbackFrom)
  const items = useMemo(() => {
    const entries: Array<
      | { readonly type: 'label'; readonly id: string; readonly text: string }
      | { readonly type: 'separator'; readonly id: string }
      | { readonly id: string; readonly label: string }
    > = []
    entries.push({ type: 'label', id: 'env-heading', text: t('env.label') })
    for (const option of environment.environments) {
      entries.push({
        id: option.id,
        label: option.kind === 'wsl' && option.distro !== undefined
          ? `WSL · ${option.distro}`
          : t('env.local'),
      })
    }
    if (environment.environments.length === 1) {
      entries.push({ type: 'label', id: 'env-none', text: t('env.none') })
    }
    if (fallbackDistro !== undefined) {
      entries.push({ type: 'label', id: 'env-fallback', text: t('env.fallback', { name: fallbackDistro }) })
    }
    if (current?.kind === 'wsl') {
      entries.push({ type: 'separator', id: 'env-actions' })
      entries.push({ id: '::add-wsl', label: t('wsl.add') })
    }
    if (environment.phase === 'error') {
      entries.push({ type: 'label', id: 'env-error', text: environment.error ?? t('env.loadError') })
    }
    return entries
  }, [environment, fallbackDistro, current, t])
  const handle = useCallback((id: string): void => {
    setOpen(false)
    setError(undefined)
    if (id === '::add-wsl') {
      onAddWsl()
      return
    }
    if (id === 'env-refresh') {
      setBusy(true)
      void onRefresh().catch((reason: unknown) => {
        setError(reason instanceof Error ? reason.message : String(reason))
      }).finally(() => { setBusy(false) })
      return
    }
    setBusy(true)
    void onSelect(id).catch((reason: unknown) => {
      setError(reason instanceof Error ? reason.message : String(reason))
    }).finally(() => { setBusy(false) })
  }, [onAddWsl, onRefresh, onSelect])
  return (
    <div className={css.environmentBar}>
      <Menu
        open={open}
        onClose={() => { setOpen(false) }}
        items={items}
        selectedIds={[environment.activeId]}
        onSelect={handle}
        align="start"
        dense
        portal
        anchor={(
          <button
            type="button"
            className={css.environmentButton}
            aria-label={t('env.switch')}
            aria-haspopup="menu"
            aria-expanded={open}
            disabled={busy}
            onClick={() => { setOpen(value => !value) }}
          >
            <span className={css.environmentCaption}>{t('env.label')}</span>
            <span className={css.environmentValue}>{currentLabel}</span>
            <IconChevronsUpDownOutlineRegular size={12} />
          </button>
        )}
      />
      {fallbackDistro !== undefined && (
        <span className={css.environmentError} role="status">{t('env.fallback', { name: fallbackDistro })}</span>
      )}
      {error !== undefined && <span className={css.environmentError} role="alert">{error}</span>}
    </div>
  )
}

/** Props of the Linux-directory picker opened by the WSL "Add workspace" action. */
export interface WslWorkspaceDialogProps {
  readonly open: boolean
  readonly distro?: string | undefined
  readonly t: WorkspaceBrowserProps['t']
  readonly listWslDirectories: WorkspaceBrowserProps['listWslDirectories']
  readonly createWslWorkspace: WorkspaceBrowserProps['createWslWorkspace']
  readonly onPicked: (workspace: WorkspaceView) => void
  readonly onClose: () => void
}

/**
 * Browse Linux directories inside the selected WSL distribution. The initial
 * listing starts at the WSL user's home; no directory is registered until the
 * user chooses "Add this directory".
 */
export function WslWorkspaceDialog({
  open, distro, t, listWslDirectories, createWslWorkspace, onPicked, onClose,
}: WslWorkspaceDialogProps) {
  const [listing, setListing] = useState<WslDirectoryListing>()
  const [loading, setLoading] = useState(false)
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string>()
  useEffect(() => {
    if (!open || distro === undefined) return
    let cancelled = false
    setListing(undefined)
    setError(undefined)
    setLoading(true)
    void listWslDirectories({ distro }).then((result) => {
      if (!cancelled) setListing(result)
    }).catch((reason: unknown) => {
      if (!cancelled) setError(reason instanceof Error ? reason.message : String(reason))
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [distro, listWslDirectories, open])
  const navigate = useCallback((path: string): void => {
    /* v8 ignore next -- the picker is absent without a distribution. */
    if (distro === undefined) return
    setLoading(true)
    setError(undefined)
    void listWslDirectories({ distro, path }).then(setListing).catch((reason: unknown) => {
      setError(reason instanceof Error ? reason.message : String(reason))
    }).finally(() => { setLoading(false) })
  }, [distro, listWslDirectories])
  const addCurrent = useCallback((): void => {
    /* v8 ignore next -- the confirm action requires a loaded listing. */
    if (distro === undefined || listing === undefined) return
    setAdding(true)
    setError(undefined)
    void createWslWorkspace({ distro, path: listing.path }).then((workspace) => {
      onPicked(workspace)
    }).catch((reason: unknown) => {
      setError(reason instanceof Error ? reason.message : String(reason))
    }).finally(() => { setAdding(false) })
  }, [createWslWorkspace, distro, listing, onPicked])
  const close = useCallback((): void => {
    if (adding) return
    onClose()
  }, [adding, onClose])
  return (
    <Modal
      open={open}
      onClose={close}
      closeLabel={t('close')}
      title={t('wsl.add')}
      {...(distro === undefined ? {} : { description: t('wsl.addDescription', { name: distro }) })}
      footer={(
        <>
          <Button variant="outline" disabled={adding} onClick={close}>{t('cancel')}</Button>
          <Button variant="primary" disabled={adding || loading || listing === undefined} onClick={addCurrent}>
            {t('wsl.addHere')}
          </Button>
        </>
      )}
    >
      <div className={css.wslPath} title={listing?.path}>{listing?.path ?? '…'}</div>
      <div className={css.wslNav}>
        <Button
          variant="outline"
          disabled={loading || adding || listing === undefined || listing.home === listing.path}
          onClick={() => { if (listing !== undefined) navigate(listing.home) }}
        >
          {t('wsl.home')}
        </Button>
        <Button
          variant="outline"
          disabled={loading || adding || listing?.parent === undefined}
          onClick={() => { if (listing?.parent !== undefined) navigate(listing.parent) }}
        >
          {t('wsl.parent')}
        </Button>
      </div>
      {loading && <div className={css.wslStatus} role="status">{t('wsl.loading')}</div>}
      {error !== undefined && <div className={css.wslError} role="alert">{error}</div>}
      {!loading && listing !== undefined && (
        <div className={css.wslDirs}>
          {listing.directories.length === 0
            ? <div className={css.wslEmpty}>{t('wsl.empty')}</div>
            : listing.directories.map(directory => (
              <button
                key={directory.path}
                type="button"
                className={css.wslDirButton}
                disabled={adding}
                onClick={() => { navigate(directory.path) }}
              >
                {directory.name}
              </button>
            ))}
        </div>
      )}
    </Modal>
  )
}
