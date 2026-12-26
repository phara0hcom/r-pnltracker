import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import styles from './SavedFiles.module.scss'
import { downloadFile } from '~/components/download'
import { Section, Table } from '~/components/screen'
import { ConfirmButton } from '~/components/ui/ConfirmButton'
import { PendingButton } from '~/components/ui/Spinner'
import { deleteSavedFile, downloadSavedFile, listSavedFiles } from '~/server/importFiles'

/** The CSVs behind past imports, kept until deleted here. */
export function SavedFiles() {
  const queryClient = useQueryClient()
  const { data: files = [] } = useQuery({
    queryKey: ['saved-files'],
    queryFn: () => listSavedFiles(),
  })

  const download = useMutation({
    mutationFn: (id: string) => downloadSavedFile({ data: { id } }),
    onSuccess: ({ filename, base64 }) => {
      // As bytes: the file is Shift-JIS, and text would come back re-encoded.
      downloadFile(filename, Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)), 'text/csv')
    },
  })
  const remove = useMutation({
    mutationFn: (id: string) => deleteSavedFile({ data: { id } }),
    onSettled: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ['saved-files'] }),
        queryClient.invalidateQueries({ queryKey: ['statement-check'] }),
      ]),
  })
  const failed = download.error ?? remove.error

  if (files.length === 0) return null

  return (
    <Section
      title="Saved files"
      description="The original CSVs, kept in case they are needed again. Deleting one leaves its trades and dividends in place; a deleted statement is no longer checked."
    >
      {failed ? (
        <p className={styles.failure} role="alert">
          {failed.message}
        </p>
      ) : null}
      <Table>
        <thead>
          <tr>
            <th scope="col">File</th>
            <th scope="col">Format</th>
            <th scope="col">Saved</th>
            <th scope="col" data-numeric>
              Size
            </th>
            <th scope="col">
              <span className="visually-hidden">Actions</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {files.map((file) => (
            <tr key={file.id}>
              <td>{file.filename}</td>
              <td>{file.fileType}</td>
              <td>{file.savedOn}</td>
              <td data-numeric>{(file.size / 1024).toFixed(1)} KB</td>
              <td>
                <div className={styles.actions}>
                  <PendingButton
                    className={styles.download}
                    aria-label={`Download ${file.filename}`}
                    pending={download.isPending && download.variables === file.id}
                    disabled={download.isPending}
                    onClick={() => {
                      download.mutate(file.id)
                    }}
                  >
                    Download
                  </PendingButton>
                  <ConfirmButton
                    size="small"
                    confirmLabel="Delete?"
                    title={`Delete ${file.filename}`}
                    pending={remove.isPending && remove.variables === file.id}
                    disabled={remove.isPending}
                    onConfirm={() => {
                      remove.mutate(file.id)
                    }}
                  >
                    Delete
                  </ConfirmButton>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </Table>
    </Section>
  )
}
