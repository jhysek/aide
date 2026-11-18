import { shell } from 'electron'
import { relative, sep } from 'node:path'
import type { AideApi } from '@shared/api'
import * as repo from '../repo'
import { documentFile, listDocuments, readDocument, removeDocument } from '../documents'
import type { Service } from './types'
import { isRunning } from '../orchestration/pipeline'
import { ServiceError } from './errors'

export const documents: Service<AideApi['documents']> = {
  list: (projectId) => listDocuments(repo.getProject(projectId), repo.listTasks(projectId)),
  read: (projectId, path) => readDocument(repo.getProject(projectId), path, repo.listTasks(projectId)),
  remove: (projectId, path) => {
    const project = repo.getProject(projectId)
    const projectTasks = repo.listTasks(projectId)
    const normalized = relative(project.path, documentFile(project, path, projectTasks)).split(sep).join('/')
    const linked = projectTasks.filter((t) => t.documentPath === normalized)
    if (linked.some((t) => isRunning(t.id))) throw new ServiceError('busy', 'Stop the planner before deleting its document.')
    removeDocument(project, normalized, projectTasks)
    for (const task of linked) repo.updateTask(task.id, { documentPath: null })
  },
  reveal: (projectId, path) => { shell.showItemInFolder(documentFile(repo.getProject(projectId), path, repo.listTasks(projectId))) }
}
