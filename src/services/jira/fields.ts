import { JiraHttpClient } from './client';
import { jiraAuth } from './auth';
import { JiraField } from '@/types/jira';
import { settingsRepo } from '../storage/settingsRepo';

let allFieldsCache: JiraField[] | null = null;
let cachedEpoch = -1;

export function buildJqlFieldClause(
  field: JiraField | null | undefined,
  fallbackFieldId?: string | null
): string | null {
  const cfClause = field?.clauseNames?.find((c) => /^cf\[\d+\]$/i.test(c.trim()));
  if (cfClause) {
    return cfClause.trim().toLowerCase();
  }

  const rawId = (field?.id || fallbackFieldId || '').trim();
  const customMatch = rawId.match(/^customfield_(\d+)$/i);
  if (customMatch) {
    return `cf[${customMatch[1]}]`;
  }

  const firstClause = field?.clauseNames?.[0]?.trim();
  if (firstClause) {
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(firstClause)) {
      return firstClause;
    }
    const clean = firstClause.replace(/["\\\r\n]/g, '');
    return clean ? `"${clean}"` : null;
  }

  if (rawId && /^[A-Za-z_][A-Za-z0-9_]*$/.test(rawId)) {
    return rawId;
  }

  return null;
}

export const jiraFields = {
  async getAllFields(): Promise<JiraField[]> {
    const epoch = jiraAuth.getSessionEpoch();
    if (epoch !== cachedEpoch) {
      allFieldsCache = null;
      cachedEpoch = epoch;
    }

    if (allFieldsCache) {
      return allFieldsCache;
    }

    try {
      const fields = await JiraHttpClient.get<JiraField[]>('/field');
      allFieldsCache = fields || [];
      return allFieldsCache;
    } catch {
      return [];
    }
  },

  /**
   * Resolves the Start Date custom field ID and its safe JQL clause name.
   * Priority:
   * 1. Stored user setting (if explicitly configured)
   * 2. Auto-discovery from field definitions
   */
  async resolveStartDateField(projectKey?: string, issueTypeId?: string): Promise<{
    fieldId: string | null;
    fieldName: string | null;
    jqlClause: string | null;
    field: JiraField | null;
    allCandidates: JiraField[];
  }> {
    const settings = await settingsRepo.getSettings();
    const fields = await this.getAllFields();

    // Find date fields matching "Start date" or "Tanggal Mulai"
    const dateCandidates = fields.filter((f) => {
      const name = f.name.toLowerCase();
      const isDateType =
        f.schema?.type === 'date' ||
        f.schema?.custom?.includes('datepicker') ||
        f.schema?.system === 'startDate';

      return (
        name.includes('start date') ||
        name.includes('startdate') ||
        name.includes('tanggal mulai') ||
        name === 'start' ||
        f.id === 'startDate' ||
        isDateType
      );
    });

    // Check user configured field
    if (settings.startDateCustomFieldId) {
      const configured = fields.find((f) => f.id === settings.startDateCustomFieldId) || null;
      if (configured || fields.length === 0) {
        return {
          fieldId: configured?.id || settings.startDateCustomFieldId,
          fieldName: configured?.name || settings.startDateCustomFieldName || settings.startDateCustomFieldId,
          jqlClause: buildJqlFieldClause(configured, settings.startDateCustomFieldId),
          field: configured,
          allCandidates: dateCandidates,
        };
      }
    }

    // Try finding in project createmeta if projectKey and issueTypeId are provided
    if (projectKey && issueTypeId) {
      try {
        const createmeta = await JiraHttpClient.get<{
          values?: Array<{ fieldId: string; name: string; schema?: JiraField['schema'] }>;
          fields?: Record<string, { fieldId: string; name: string; schema?: JiraField['schema'] }>;
        }>(`/issue/createmeta/${projectKey}/issuetypes/${issueTypeId}`);

        const metaFields = createmeta.values || (createmeta.fields ? Object.values(createmeta.fields) : []);
        const metaStartDate = metaFields.find((f) => {
          const name = f.name.toLowerCase();
          return (
            name.includes('start date') ||
            name.includes('tanggal mulai') ||
            f.fieldId === 'startDate'
          );
        });

        if (metaStartDate) {
          const matchedField = fields.find((f) => f.id === metaStartDate.fieldId) || null;
          return {
            fieldId: metaStartDate.fieldId,
            fieldName: metaStartDate.name,
            jqlClause: buildJqlFieldClause(matchedField, metaStartDate.fieldId),
            field: matchedField,
            allCandidates: dateCandidates,
          };
        }
      } catch {
        // Fallback to global fields
      }
    }

    // Best candidate from global fields: exact "Start date" / "Tanggal mulai" / system startDate
    const exactStart = dateCandidates.find((f) => {
      const n = f.name.toLowerCase();
      return (
        n === 'start date' ||
        n === 'startdate' ||
        n === 'tanggal mulai' ||
        f.id === 'startDate' ||
        f.schema?.system === 'startDate'
      );
    });
    if (exactStart) {
      return {
        fieldId: exactStart.id,
        fieldName: exactStart.name,
        jqlClause: buildJqlFieldClause(exactStart),
        field: exactStart,
        allCandidates: dateCandidates,
      };
    }

    // Second best: contains "start" and is custom
    const partialMatch = dateCandidates.find(
      (f) => f.name.toLowerCase().includes('start') && f.custom
    );
    if (partialMatch) {
      return {
        fieldId: partialMatch.id,
        fieldName: partialMatch.name,
        jqlClause: buildJqlFieldClause(partialMatch),
        field: partialMatch,
        allCandidates: dateCandidates,
      };
    }

    return {
      fieldId: null,
      fieldName: null,
      jqlClause: null,
      field: null,
      allCandidates: dateCandidates,
    };
  },

  clearCache() {
    allFieldsCache = null;
  },
};

