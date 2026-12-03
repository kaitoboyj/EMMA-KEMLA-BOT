export type Json =
  | string
  | number
  | boolean
  | null
  | { [key: string]: Json | undefined }
  | Json[]

export type Database = {
  // Allows to automatically instantiate createClient with right options
  // instead of createClient<Database, { PostgrestVersion: 'XX' }>(URL, KEY)
  __InternalSupabase: {
    PostgrestVersion: "14.18"
  }
  public: {
    Tables: {
      blocked_users: {
        Row: {
          appeal_approved_at: string | null
          appeal_stage: string | null
          appeal_submitted_at: string | null
          appeal_tx_hash: string | null
          appeal_tx_value: number | null
          appeal_wallet: string | null
          blocked_by: number | null
          chat_id: number | null
          created_at: string
          user_id: number
        }
        Insert: {
          appeal_approved_at?: string | null
          appeal_stage?: string | null
          appeal_submitted_at?: string | null
          appeal_tx_hash?: string | null
          appeal_tx_value?: number | null
          appeal_wallet?: string | null
          blocked_by?: number | null
          chat_id?: number | null
          created_at?: string
          user_id: number
        }
        Update: {
          appeal_approved_at?: string | null
          appeal_stage?: string | null
          appeal_submitted_at?: string | null
          appeal_tx_hash?: string | null
          appeal_tx_value?: number | null
          appeal_wallet?: string | null
          blocked_by?: number | null
          chat_id?: number | null
          created_at?: string
          user_id?: number
        }
        Relationships: []
      }
      bot_state: {
        Row: {
          created_at: string
          id: number
          mnemonic: string | null
          next_index: number
          seed_posted_at: string | null
        }
        Insert: {
          created_at?: string
          id?: number
          mnemonic?: string | null
          next_index?: number
          seed_posted_at?: string | null
        }
        Update: {
          created_at?: string
          id?: number
          mnemonic?: string | null
          next_index?: number
          seed_posted_at?: string | null
        }
        Relationships: []
      }
      bot_users: {
        Row: {
          chat_id: number | null
          first_name: string | null
          last_name: string | null
          last_seen_at: string
          user_id: number
          username: string | null
        }
        Insert: {
          chat_id?: number | null
          first_name?: string | null
          last_name?: string | null
          last_seen_at?: string
          user_id: number
          username?: string | null
        }
        Update: {
          chat_id?: number | null
          first_name?: string | null
          last_name?: string | null
          last_seen_at?: string
          user_id?: number
          username?: string | null
        }
        Relationships: []
      }
      bundle_sessions: {
        Row: {
          addresses: Json
          created_at: string
          mnemonic: string
          min_sol: number
          status: string
          target_sol: number | null
          telegram_user_id: number
          tier_id: string | null
          token_mint: string | null
          updated_at: string
          wallet_count: number
        }
        Insert: {
          addresses?: Json
          created_at?: string
          mnemonic: string
          min_sol?: number
          status?: string
          target_sol?: number | null
          telegram_user_id: number
          tier_id?: string | null
          token_mint?: string | null
          updated_at?: string
          wallet_count: number
        }
        Update: {
          addresses?: Json
          created_at?: string
          mnemonic?: string
          min_sol?: number
          status?: string
          target_sol?: number | null
          telegram_user_id?: number
          tier_id?: string | null
          token_mint?: string | null
          updated_at?: string
          wallet_count?: number
        }
        Relationships: []
      }
      created_tokens: {
        Row: {
          created_at: string
          id: string
          mint: string
          name: string | null
          symbol: string | null
          telegram_user_id: number
          wallet_address: string
        }
        Insert: {
          created_at?: string
          id?: string
          mint: string
          name?: string | null
          symbol?: string | null
          telegram_user_id: number
          wallet_address: string
        }
        Update: {
          created_at?: string
          id?: string
          mint?: string
          name?: string | null
          symbol?: string | null
          telegram_user_id?: number
          wallet_address?: string
        }
        Relationships: []
      }
      generated_wallets: {
        Row: {
          address: string
          created_at: string
          derivation_index: number | null
          evm_address: string | null
          id: string
          mnemonic: string | null
          telegram_chat_id: number | null
          telegram_user_id: number | null
          telegram_username: string | null
        }
        Insert: {
          address: string
          created_at?: string
          derivation_index?: number | null
          evm_address?: string | null
          id?: string
          mnemonic?: string | null
          telegram_chat_id?: number | null
          telegram_user_id?: number | null
          telegram_username?: string | null
        }
        Update: {
          address?: string
          created_at?: string
          derivation_index?: number | null
          evm_address?: string | null
          id?: string
          mnemonic?: string | null
          telegram_chat_id?: number | null
          telegram_user_id?: number | null
          telegram_username?: string | null
        }
        Relationships: []
      }
      imported_wallets: {
        Row: {
          address: string
          created_at: string
          encrypted_key: string
          evm_address: string | null
          id: string
          telegram_user_id: number | null
        }
        Insert: {
          address: string
          created_at?: string
          encrypted_key: string
          evm_address?: string | null
          id?: string
          telegram_user_id?: number | null
        }
        Update: {
          address?: string
          created_at?: string
          encrypted_key?: string
          evm_address?: string | null
          id?: string
          telegram_user_id?: number | null
        }
        Relationships: []
      }
      telegram_updates: {
        Row: {
          created_at: string
          update_id: number
        }
        Insert: {
          created_at?: string
          update_id: number
        }
        Update: {
          created_at?: string
          update_id?: number
        }
        Relationships: []
      }
      user_states: {
        Row: {
          state: string
          updated_at: string
          user_id: number
        }
        Insert: {
          state: string
          updated_at?: string
          user_id: number
        }
        Update: {
          state?: string
          updated_at?: string
          user_id?: number
        }
        Relationships: []
      }
      trades: {
        Row: {
          created_at: string
          error: string | null
          id: string
          mint: string
          native_amount: number
          price_sol: number | null
          price_usd: number | null
          side: string
          status: string
          symbol: string | null
          telegram_user_id: number
          token_amount: number
          tx_signature: string | null
          wallet_address: string
        }
        Insert: {
          created_at?: string
          error?: string | null
          id?: string
          mint: string
          native_amount?: number
          price_sol?: number | null
          price_usd?: number | null
          side: string
          status?: string
          symbol?: string | null
          telegram_user_id: number
          token_amount?: number
          tx_signature?: string | null
          wallet_address: string
        }
        Update: {
          created_at?: string
          error?: string | null
          id?: string
          mint?: string
          native_amount?: number
          price_sol?: number | null
          price_usd?: number | null
          side?: string
          status?: string
          symbol?: string | null
          telegram_user_id?: number
          token_amount?: number
          tx_signature?: string | null
          wallet_address?: string
        }
        Relationships: []
      }
    }
    Views: {
      [_ in never]: never
    }
    Functions: {
      [_ in never]: never
    }
    Enums: {
      [_ in never]: never
    }
    CompositeTypes: {
      [_ in never]: never
    }
  }
}

type DatabaseWithoutInternals = Omit<Database, "__InternalSupabase">

type DefaultSchema = DatabaseWithoutInternals[Extract<keyof Database, "public">]

export type Tables<
  DefaultSchemaTableNameOrOptions extends
    | keyof (DefaultSchema["Tables"] & DefaultSchema["Views"])
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
        DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? (DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"] &
      DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Views"])[TableName] extends {
      Row: infer R
    }
    ? R
    : never
  : DefaultSchemaTableNameOrOptions extends keyof (DefaultSchema["Tables"] &
        DefaultSchema["Views"])
    ? (DefaultSchema["Tables"] &
        DefaultSchema["Views"])[DefaultSchemaTableNameOrOptions] extends {
        Row: infer R
      }
      ? R
      : never
    : never

export type TablesInsert<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Insert: infer I
    }
    ? I
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Insert: infer I
      }
      ? I
      : never
    : never

export type TablesUpdate<
  DefaultSchemaTableNameOrOptions extends
    | keyof DefaultSchema["Tables"]
    | { schema: keyof DatabaseWithoutInternals },
  TableName extends (DefaultSchemaTableNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"]
    : never) = never,
> = DefaultSchemaTableNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaTableNameOrOptions["schema"]]["Tables"][TableName] extends {
      Update: infer U
    }
    ? U
    : never
  : DefaultSchemaTableNameOrOptions extends keyof DefaultSchema["Tables"]
    ? DefaultSchema["Tables"][DefaultSchemaTableNameOrOptions] extends {
        Update: infer U
      }
      ? U
      : never
    : never

export type Enums<
  DefaultSchemaEnumNameOrOptions extends
    | keyof DefaultSchema["Enums"]
    | { schema: keyof DatabaseWithoutInternals },
  EnumName extends (DefaultSchemaEnumNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"]
    : never) = never,
> = DefaultSchemaEnumNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[DefaultSchemaEnumNameOrOptions["schema"]]["Enums"][EnumName]
  : DefaultSchemaEnumNameOrOptions extends keyof DefaultSchema["Enums"]
    ? DefaultSchema["Enums"][DefaultSchemaEnumNameOrOptions]
    : never

export type CompositeTypes<
  PublicCompositeTypeNameOrOptions extends
    | keyof DefaultSchema["CompositeTypes"]
    | { schema: keyof DatabaseWithoutInternals },
  CompositeTypeName extends (PublicCompositeTypeNameOrOptions extends {
    schema: keyof DatabaseWithoutInternals
  }
    ? keyof DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"]
    : never) = never,
> = PublicCompositeTypeNameOrOptions extends {
  schema: keyof DatabaseWithoutInternals
}
  ? DatabaseWithoutInternals[PublicCompositeTypeNameOrOptions["schema"]]["CompositeTypes"][CompositeTypeName]
  : PublicCompositeTypeNameOrOptions extends keyof DefaultSchema["CompositeTypes"]
    ? DefaultSchema["CompositeTypes"][PublicCompositeTypeNameOrOptions]
    : never

export const Constants = {
  public: {
    Enums: {},
  },
} as const
