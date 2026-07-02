import { Component, ElementRef, EventEmitter, Input, Output, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { FontAwesomeModule } from '@fortawesome/angular-fontawesome';

export interface ChatSendPayload {
  text: string;
  files: File[];
}

@Component({
  selector: 'app-chat-input',
  standalone: true,
  imports: [CommonModule, FormsModule, FontAwesomeModule],
  templateUrl: './chat-input.component.html',
  styleUrls: ['./chat-input.component.scss']
})
export class ChatInputComponent {
  @Input() isLoading = false;
  @Input() isLocked = false;
  @Input() lockMessage = '';
  @Output() send = new EventEmitter<ChatSendPayload>();
  @Output() cancel = new EventEmitter<void>();

  @ViewChild('attachInput') private attachInput?: ElementRef<HTMLInputElement>;

  userInput = '';
  attachedFiles: File[] = [];
  isFocused = false;

  onEnterKey(event: Event): void {
    const keyboardEvent = event as KeyboardEvent;
    if (!keyboardEvent.shiftKey) {
      event.preventDefault();
      if ((this.userInput.trim() || this.attachedFiles.length) && !this.isLoading && !this.isLocked) {
        this.handleSend();
      }
    }
  }

  handleSend(): void {
    if ((!this.userInput.trim() && !this.attachedFiles.length) || this.isLocked) return;
    this.send.emit({
      text: this.userInput,
      files: [...this.attachedFiles],
    });
    this.userInput = '';
    this.attachedFiles = [];
  }

  handleCancel(): void {
    this.cancel.emit();
  }

  openAttachDialog(): void {
    if (this.isLocked || this.isLoading) {
      return;
    }
    this.attachInput?.nativeElement.click();
  }

  onAttachFiles(event: Event): void {
    const input = event.target as HTMLInputElement;
    if (!input.files) return;
    const files = Array.from(input.files);
    const map = new Map<string, File>();
    [...this.attachedFiles, ...files].forEach((file) => {
      map.set(`${file.name}-${file.size}-${file.lastModified}`, file);
    });
    this.attachedFiles = Array.from(map.values());
    input.value = '';
  }

  removeAttachedFile(index: number): void {
    this.attachedFiles = this.attachedFiles.filter((_, i) => i !== index);
  }

  /**
   * Append text to the current input (used for file attach)
   */
  appendText(text: string): void {
    if (this.userInput.trim()) {
      this.userInput = this.userInput.trimEnd() + '\n' + text;
    } else {
      this.userInput = text;
    }
  }
}
